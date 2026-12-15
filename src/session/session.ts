import type {
  Runtime,
  RuntimeOptions,
  RuntimeSupport,
  WorkspaceReleaseRequest,
} from '@waffle-os/runtime'
import type { WorkspacesApi } from '@waffle-os/runtime/workspaces'
import { bootImage } from './boot'
import type { Image, Manifest } from './catalog'
import type { Confirmation } from './ownership'
import { PreviewDemos } from './demos'
import { defaults, directory, lookup, type CaptureOptions } from './programs'
import { Provisioner } from './provision'
import {
  Foreground,
  LeaderExit,
  awaitResult,
  cancelled,
  environment,
  Exit,
  type CommandConfig,
  type LaunchOptions,
} from './foreground'
import { monitorHandoff } from './handoff'
import {
  Stage,
  type BootEvent,
  BUSY_POLICY,
  Consent,
  Phase,
  Refusal,
  TakeoverStatus,
  WORKSPACE_BUSY,
  type State,
} from './state'
import {
  checkSupport,
  describe,
  OPFS,
  RELOAD_GRACE_MS,
  replaceHome,
  storageInfo,
  WORKSPACE,
} from './storage'
import { openWaylandRuntime, type WaylandRuntimePort } from './wayland'

interface Platform {
  image: Image
  createRuntime(options: RuntimeOptions): Runtime
  probeRuntimeSupport(): Promise<RuntimeSupport>
  requestTakeover: WorkspacesApi['requestTakeover']
}

const BUSY_MESSAGE = '/home/user is held by another tab'

const REFUSAL_MESSAGE = {
  [Refusal.Unresponsive]: 'The other tab did not respond. Close it or retry.',
  [Refusal.FlushFailed]: 'The other tab could not save. Retry there first.',
  [Refusal.Declined]: 'The other tab declined. Finish work or retry saving there first.',
}

export interface TerminalChannel {
  output?: Foreground['output']
  readonly attached: boolean
  readonly geometry: { readonly cols: number; readonly rows: number }
  resize(cols: number, rows: number): void
  writeInput(bytes: Uint8Array): Promise<void>
  cancelLaunch(): void
  runForeground(
    name: string,
    args?: readonly string[],
    options?: LaunchOptions,
  ): Promise<
    | Awaited<ReturnType<Foreground['run']>>
    | { readonly kind: typeof Exit.Failed; readonly error: string }
  >
  dispose(): void
}

interface ActiveJob {
  readonly abort: AbortController
  readonly done: Promise<unknown>
  readonly running?: string
}

interface ChannelState {
  readonly foreground: Foreground
  pending?: AbortController
  disposed: boolean
}

export class Session {
  private readonly channels = new Set<ChannelState>()
  private readonly primaryChannel: TerminalChannel
  private runtime?: Runtime
  private image?: Provisioner
  private demos = new PreviewDemos()
  private waylandPort?: Awaited<ReturnType<typeof openWaylandRuntime>>
  private waylandPending?: Promise<WaylandRuntimePort>
  private waiting = new AbortController()
  private slot = Promise.resolve()
  private lifetime = new AbortController()
  private transition?: Promise<void>
  private closing?: Promise<void>
  private readonly jobs = new Set<ActiveJob>()
  private saving: Promise<void> = Promise.resolve()
  private snapshot: State = { phase: Phase.Closed }
  onSaveError?: (message: string) => void
  onBoot?: (event: BootEvent) => void
  onChange?: (state: State) => void
  onStopping?: () => Promise<void>

  constructor(private readonly platform: Platform) {
    this.primaryChannel = this.createTerminalChannel()
  }

  get state() {
    return this.snapshot
  }

  private publish(state: State) {
    this.snapshot = state
    this.onChange?.(state)
  }

  private update(fields: Partial<State>) {
    this.publish({ ...this.state, ...fields })
  }

  open() {
    return this.start(false)
  }

  takeOver() {
    if (this.state.phase !== Phase.Busy) return Promise.resolve()
    return this.start(true)
  }

  private start(takeover: boolean) {
    if (this.closing || this.transition || this.runtime)
      return this.closing ?? this.transition ?? Promise.resolve()
    this.lifetime = new AbortController()
    return this.begin(Phase.Booting, () => this.boot(takeover))
  }

  private begin(phase: Phase, action: () => Promise<void>) {
    const pending = Promise.resolve()
      .then(action)
      .finally(() => {
        this.transition = undefined
      })
    this.transition = pending
    this.publish({ phase })
    return pending
  }

  private async requestRelease(signal: AbortSignal) {
    const result = await this.platform.requestTakeover(WORKSPACE, { signal })
    if (result.status !== TakeoverStatus.Busy) return true
    if (!signal.aborted)
      this.publish({ phase: Phase.Busy, message: REFUSAL_MESSAGE[result.reason] })
    return false
  }

  private async boot(takeover: boolean, pinned?: Manifest, message?: string) {
    const { signal } = this.lifetime
    try {
      signal.throwIfAborted()
      const startedAt = performance.now()
      checkSupport(await this.platform.probeRuntimeSupport())
      signal.throwIfAborted()
      this.onBoot?.({ stage: Stage.Preflight, startedAt })
      if (takeover && !(await this.requestRelease(signal))) return
      if (signal.aborted) return
      const runtime = this.create(signal)
      const { record, held, storage } = await bootImage(
        runtime,
        this.platform.image,
        signal,
        this.onBoot,
        pinned,
      )
      if (signal.aborted) return
      this.waiting = new AbortController()
      this.demos = new PreviewDemos()
      this.image = new Provisioner(
        runtime.filesystem,
        this.platform.image,
        record,
        held,
        (work) => this.exclusive(work),
        (error) => void this.stop(error.message),
      )
      this.onBoot?.({ stage: Stage.Ready, message })
      this.publish({
        phase: Phase.Ready,
        backend: runtime.filesystem.vfs.storage,
        defaults,
        storage,
        message,
      })
      if (!pinned && !signal.aborted) this.image.start()
    } catch (error) {
      await this.bootFailed(error, signal)
    }
  }

  private create(signal: AbortSignal) {
    const runtime: Runtime = this.platform.createRuntime({
      preparedReceipts: this.platform.image.units.map((unit) => unit.receipt),
      filesystem: {
        name: WORKSPACE,
        storage: OPFS,
        onBusy: BUSY_POLICY,
        onStateChange: ({ error }) => {
          if (error && !signal.aborted && this.runtime === runtime)
            this.update({ message: describe(error) })
        },
      },
      workspaceOwnership: {
        reloadGraceMs: RELOAD_GRACE_MS,
        signal,
        onReleaseRequest: (request) => this.release(runtime, request),
      },
    })
    runtime.filesystem.onOwnershipLost = () => {
      if (this.runtime === runtime)
        void this.stop('This tab lost ownership of the workspace.', true)
    }
    this.runtime = runtime
    return runtime
  }

  private async bootFailed(error: unknown, signal: AbortSignal) {
    const failure = await this.dispose()
    if (signal.aborted) return
    if (!failure && error instanceof Error && 'code' in error && error.code === WORKSPACE_BUSY) {
      this.publish({ phase: Phase.Busy, message: BUSY_MESSAGE })
      return
    }
    const detail = failure ?? describe(error)
    this.publish({
      phase: Phase.Failed,
      message: `${detail} Open Waffle OS in its own HTTPS tab with OPFS storage enabled and retry.`,
    })
  }

  checkpoint() {
    const { phase, releasing } = this.state
    if (releasing || (phase !== Phase.Ready && phase !== Phase.Running)) return Promise.resolve()
    return this.save().then(() => {
      if (
        !this.state.saveError &&
        !this.state.releasing &&
        !this.closing &&
        this.state.phase === Phase.Ready
      )
        this.image?.resume()
    })
  }

  private save() {
    const runtime = this.runtime
    if (!runtime) return this.saving
    this.saving = this.saving.then(async () => {
      try {
        if (runtime.filesystem.ownershipLost) return
        await runtime.filesystem.flush()
        this.update({ saveError: undefined })
      } catch (error) {
        const saveError = `Could not save. ${describe(error)}`
        this.update({ saveError })
        if (this.state.phase !== Phase.Closed) this.onSaveError?.(saveError)
      }
    })
    return this.saving
  }

  private async release(runtime: Runtime, { signal }: WorkspaceReleaseRequest) {
    if (this.runtime !== runtime || signal.aborted || this.state.saveError) return Consent.Decline
    if (
      this.state.phase !== Phase.Ready ||
      this.jobs.size > 0 ||
      this.state.releasing ||
      this.closing
    )
      return Consent.Decline
    const image = this.image!
    const ended = AbortSignal.any([signal, this.lifetime.signal])
    this.update({ releasing: true })
    this.waiting.abort()
    await image.stop()
    if (
      this.closing ||
      runtime.filesystem.ownershipLost ||
      image.uncertain ||
      this.runtime !== runtime
    )
      return Consent.Decline
    await this.save()
    const resume = () => {
      ended.removeEventListener('abort', resume)
      if (
        this.runtime !== runtime ||
        this.closing ||
        runtime.filesystem.ownershipLost ||
        this.state.phase !== Phase.Ready
      )
        return
      this.waiting = new AbortController()
      this.update({ releasing: false })
      if (!this.state.saveError) image.resume()
    }
    if (
      ended.aborted ||
      this.state.saveError ||
      this.runtime !== runtime ||
      runtime.filesystem.ownershipLost
    ) {
      resume()
      return Consent.Decline
    }
    ended.addEventListener('abort', resume, { once: true })
    monitorHandoff(runtime.filesystem, ended, resume)
    return Consent.Release
  }

  get activeJobCount() {
    return this.jobs.size
  }

  createTerminalChannel(): TerminalChannel {
    const state: ChannelState = { foreground: new Foreground(), disposed: false }
    this.channels.add(state)
    const runForeground: TerminalChannel['runForeground'] = (name, args = [], options = {}) =>
      this.runOnChannel(state, name, args, options)
    return {
      get output() {
        return state.foreground.output
      },
      set output(sink: Foreground['output']) {
        state.foreground.output = sink
      },
      get attached() {
        return state.foreground.attached
      },
      get geometry() {
        return state.foreground.geometry
      },
      resize(cols: number, rows: number) {
        state.foreground.resize(cols, rows)
      },
      writeInput(bytes: Uint8Array) {
        return state.foreground.send(bytes)
      },
      cancelLaunch() {
        if (!state.foreground.attached) state.pending?.abort()
      },
      runForeground,
      dispose: () => {
        if (state.disposed) return
        state.disposed = true
        state.pending?.abort()
        state.foreground.output = undefined
        this.channels.delete(state)
      },
    }
  }

  set output(sink: Foreground['output']) {
    this.primaryChannel.output = sink
  }

  get attached() {
    return this.primaryChannel.attached
  }

  resize(cols: number, rows: number) {
    this.primaryChannel.resize(cols, rows)
  }

  writeInput(bytes: Uint8Array) {
    return this.primaryChannel.writeInput(bytes)
  }

  cancelLaunch() {
    this.primaryChannel.cancelLaunch()
  }

  openWayland(): Promise<WaylandRuntimePort> {
    if (this.waylandPending) return this.waylandPending
    const runtime = this.runtime
    if (
      !runtime ||
      this.closing ||
      this.state.releasing ||
      (this.state.phase !== Phase.Ready && this.state.phase !== Phase.Running)
    ) {
      return Promise.reject(new Error('Session unavailable.'))
    }
    const signal = this.lifetime.signal
    const opening = openWaylandRuntime(runtime, signal).then(
      async (port) => {
        if (this.runtime !== runtime || signal.aborted || this.closing) {
          await port.close()
          throw new Error('Session closed while opening Wayland runtime.')
        }
        this.waylandPort = port
        return port
      },
      (error) => {
        if (this.waylandPending === opening) this.waylandPending = undefined
        throw error
      },
    )
    this.waylandPending = opening
    return opening
  }

  private exclusive<T>(work: () => Promise<T>) {
    const result = this.slot.then(work)
    this.slot = result.then(
      () => {},
      () => {},
    )
    return result
  }

  private async launch<T>(
    name: string,
    options: LaunchOptions,
    signal: AbortSignal,
    work: (
      path: string,
      config: CommandConfig,
      signal: AbortSignal,
      systemShell: boolean,
    ) => Promise<T>,
  ) {
    const image = this.requireOpen()
    const runtime = this.runtime!
    if (this.waylandPending) await this.waylandPending.catch(() => {})
    signal.throwIfAborted()
    const config: CommandConfig = {
      cwd: options.cwd ?? defaults.cwd,
      env: environment(defaults.env, options),
    }
    // Display setup is optional for both interactive and captured commands.
    const graphics = await this.waylandPort?.graphics().catch(() => undefined)
    if (graphics) config.graphics = graphics
    for (;;) {
      signal.throwIfAborted()
      const { selected, path, systemShell } = await lookup(
        runtime.filesystem,
        image,
        name,
        config.env.PATH,
        config.cwd,
        signal,
        this.demos,
      )
      const outcome = await this.exclusive(async () => {
        signal.throwIfAborted()
        if (this.requireOpen() !== image) throw new Error('Session unavailable.')
        if (image.record !== selected) return
        if (!path) return { missing: true as const }
        return {
          job: this.startJob(
            (stop) => work(path, config, AbortSignal.any([stop, signal]), systemShell),
            name,
          ),
        }
      })
      if (!outcome) continue
      if ('missing' in outcome) return { missing: true as const }
      return { value: await outcome.job }
    }
  }

  private async runOnChannel(
    channel: ChannelState,
    name: string,
    args: readonly string[] = [],
    options: LaunchOptions = {},
  ) {
    if (channel.disposed || channel.pending) throw new Error('Session unavailable.')
    const pending = new AbortController()
    channel.pending = pending
    const signal = AbortSignal.any([
      this.waiting.signal,
      pending.signal,
      options.signal ?? pending.signal,
    ])
    try {
      const result = await this.launch(name, options, signal, (path, config, stop, systemShell) => {
        const leaderExit = options.onLeaderExit ?? (systemShell ? LeaderExit.Stop : undefined)
        const launchConfig = leaderExit ? { ...config, onLeaderExit: leaderExit } : config
        return channel.foreground.run(this.runtime!, path, args, launchConfig, stop)
      })
      if ('missing' in result) return { kind: Exit.Failed, error: 'Command not found' } as const
      return result.value
    } catch (error) {
      if (signal.aborted) return cancelled
      throw error
    } finally {
      if (channel.pending === pending) channel.pending = undefined
    }
  }

  runForeground(name: string, args: readonly string[] = [], options: LaunchOptions = {}) {
    return this.primaryChannel.runForeground(name, args, options)
  }

  async runCaptured(
    name: string,
    args: readonly string[],
    { signal: caller, ...options }: CaptureOptions = {},
  ) {
    const signal = AbortSignal.any([this.waiting.signal, caller ?? this.waiting.signal])
    const result = await this.launch(name, {}, signal, (path, config, stop) => {
      stop.throwIfAborted()
      return awaitResult(this.runtime!.spawn(path, args, { ...config, ...options }), stop)
    })
    if ('missing' in result) throw new Error('Command not found: ' + name)
    return result.value
  }

  async resolveDirectory(path: string, fromCwd = defaults.cwd) {
    this.requireOpen()
    return directory(this.runtime!.filesystem, path, fromCwd)
  }
  listPrograms() {
    return this.image?.list() ?? []
  }

  async status(geometry = this.primaryChannel.geometry) {
    const storage = await storageInfo(globalThis.navigator?.storage)
    return {
      ...geometry,
      backend: this.state.backend!,
      ...this.requireOpen().status(),
      storage,
    }
  }

  async installProgram(name: string) {
    const image = this.requireOpen()
    await image.install(name, this.waiting.signal)
  }
  async cleanImages(confirm: Confirmation) {
    const image = this.requireReady()
    return this.run((signal) => image.cleanup(signal, confirm))
  }

  private requireOpen() {
    const { phase, releasing } = this.state
    if (
      !this.image ||
      releasing ||
      this.closing ||
      (phase !== Phase.Ready && phase !== Phase.Running)
    )
      throw new Error('Session unavailable.')
    return this.image
  }

  private requireReady() {
    if (
      !this.image ||
      this.state.phase !== Phase.Ready ||
      this.jobs.size > 0 ||
      this.state.releasing ||
      this.closing
    )
      throw new Error('Session unavailable.')
    return this.image
  }

  async run<T>(work: (signal: AbortSignal) => Promise<T>, running?: string) {
    const image = this.requireOpen()
    const job = await this.exclusive(async () => {
      if (this.requireOpen() !== image) throw new Error('Session unavailable.')
      return this.startJob(work, running)
    })
    return job
  }

  private startJob<T>(work: (signal: AbortSignal) => Promise<T>, running?: string): Promise<T> {
    this.requireOpen()
    const abort = new AbortController()
    const run = async (): Promise<T> => {
      try {
        return await work(abort.signal)
      } finally {
        this.jobs.delete(job)
        if (!abort.signal.aborted) await this.finishWork()
      }
    }
    const done = Promise.resolve().then(run)
    const job: ActiveJob = { abort, done, running }
    this.jobs.add(job)
    this.update({ phase: Phase.Running, running })
    return done
  }

  private async finishWork() {
    await this.save()
    if (this.state.phase !== Phase.Running || this.closing) return
    if (this.jobs.size === 0) {
      this.update({ phase: Phase.Ready, running: undefined })
      return
    }
    const next = Array.from(this.jobs).at(-1)
    this.update({ phase: Phase.Running, running: next?.running })
  }

  private async join() {
    this.waiting.abort()
    for (const channel of this.channels) channel.pending?.abort()
    const provision = this.image?.stop()
    const stopping = this.onStopping?.()
    const activeJobs = Array.from(this.jobs)
    for (const job of activeJobs) job.abort.abort()
    await stopping
    await Promise.allSettled(activeJobs.map((job) => job.done))
    await provision
    await this.slot
    await this.saving
  }

  resetHome() {
    if (this.closing) return this.closing
    if (this.transition) return this.transition
    const { phase, releasing, resetFailed } = this.state
    if (!this.runtime || releasing) return Promise.resolve()
    if (phase !== Phase.Ready && phase !== Phase.Running && !resetFailed) return Promise.resolve()
    const runtime = this.runtime
    this.waiting.abort()
    return this.begin(Phase.Resetting, () => this.reset(runtime))
  }

  private async reset(runtime: Runtime) {
    const { signal } = this.lifetime
    await this.join()
    if (signal.aborted) return
    const record = this.image!.record
    try {
      await replaceHome(runtime.filesystem, signal, record)
    } catch (error) {
      if (signal.aborted) return
      this.publish({
        phase: Phase.Failed,
        resetFailed: true,
        message: `Home may be partially removed. ${describe(error)} Confirm reset to retry.`,
      })
      return
    }
    const failure = await this.dispose()
    if (signal.aborted) return
    if (failure) return this.publish({ phase: Phase.Failed, message: failure })
    await this.boot(false, record, 'Home reset.')
  }

  close() {
    return this.stop()
  }

  private stop(reason?: string, ownershipLost = false) {
    if (this.closing) return this.closing
    if (this.state.phase === Phase.Closed) return Promise.resolve()
    const flush =
      !reason &&
      !this.state.releasing &&
      (this.state.phase === Phase.Ready || this.state.phase === Phase.Running)
    this.closing = Promise.resolve().then(async () => {
      await this.transition
      await this.join()
      if (flush) await this.save()
      const failure = await this.dispose()
      this.closing = undefined
      this.publish({
        phase: Phase.Closed,
        message: failure ?? reason,
        ownershipLost,
        synced: flush && !this.state.saveError,
        saveError: this.state.saveError,
      })
    })
    this.waiting.abort()
    this.lifetime.abort()
    this.publish({ phase: Phase.Closed, closing: true, saveError: this.state.saveError })
    return this.closing
  }

  private async dispose() {
    const { runtime, waylandPort, waylandPending } = this
    this.runtime = undefined
    this.image = undefined
    this.demos = new PreviewDemos()
    this.waylandPort = undefined
    this.waylandPending = undefined
    if (waylandPort) {
      await waylandPort.close().catch(() => {})
    } else if (waylandPending) {
      const late = await waylandPending.catch(() => undefined)
      await late?.close().catch(() => {})
    }
    try {
      await runtime?.dispose()
    } catch (error) {
      return `Could not close the workspace. ${describe(error)}`
    }
    return undefined
  }
}
