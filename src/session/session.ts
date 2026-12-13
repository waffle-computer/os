import type {
  Runtime,
  RuntimeOptions,
  RuntimeSupport,
  WorkspaceReleaseRequest,
} from '@waffle-os/runtime'
import type { WorkspacesApi } from '@waffle-os/runtime/workspaces'
import { bootImage } from './boot'
import { preload, LOADED, type PreloadOptions, type Progress } from './preload'
import type { CaptureOptions, ProgramImage } from './programs'
import { Foreground, type LaunchOptions } from './foreground'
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
  DIRECTORY,
  describe,
  NO_GRACE,
  OPFS,
  RELOAD_GRACE_MS,
  replaceHome,
  storageInfo,
  WORKSPACE,
} from './storage'

interface Platform {
  createRuntime(options: RuntimeOptions): Runtime
  probeRuntimeSupport(): Promise<RuntimeSupport>
  requestTakeover: WorkspacesApi['requestTakeover']
}

interface BootOptions {
  preload?: boolean
}

const BUSY_MESSAGE = '/home/user is held by another tab'

export class Session {
  private readonly foreground = new Foreground()
  private runtime?: Runtime
  private image?: ProgramImage
  private lifetime = new AbortController()
  private transition?: Promise<void>
  private closing?: Promise<void>
  private active?: { abort: AbortController; done: Promise<unknown> }
  private readonly loads = new Map<Promise<void>, string>()
  private saving: Promise<void> = Promise.resolve()
  private snapshot: State = { phase: Phase.Closed }
  private preloads = new AbortController()
  private warming?: Promise<Progress>
  private preloadFailures = 0
  onSaveError?: (message: string) => void
  onBoot?: (event: BootEvent) => void
  onChange?: (state: State) => void
  onStopping?: () => Promise<void>

  constructor(private readonly platform: Platform) {}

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

  open(options?: BootOptions) {
    return this.start(false, options)
  }

  takeOver(options?: BootOptions) {
    if (this.state.phase !== Phase.Busy) return Promise.resolve()
    return this.start(true, options)
  }

  private start(takeover: boolean, options?: BootOptions) {
    if (this.closing || this.transition || this.runtime)
      return this.closing ?? this.transition ?? Promise.resolve()
    this.lifetime = new AbortController()
    return this.begin(Phase.Booting, () => this.boot(takeover, options))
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

  private async grace(takeover: boolean) {
    if (!takeover) return RELOAD_GRACE_MS
    const result = await this.platform.requestTakeover(WORKSPACE, { signal: this.lifetime.signal })
    if (result.status !== TakeoverStatus.Busy) return RELOAD_GRACE_MS
    // 0.0.179 probes IndexedDB for a free OPFS root. Try the real lock exactly once.
    if (result.reason === Refusal.Unresponsive) return NO_GRACE
    const message =
      result.reason === Refusal.FlushFailed
        ? 'The other tab could not save. Retry there first.'
        : 'The other tab declined. Finish work or retry saving there first.'
    if (!this.lifetime.signal.aborted) this.publish({ phase: Phase.Busy, message })
    return undefined
  }

  private async boot(takeover: boolean, options?: BootOptions, message?: string) {
    const { signal } = this.lifetime
    try {
      signal.throwIfAborted()
      const startedAt = performance.now()
      checkSupport(await this.platform.probeRuntimeSupport())
      signal.throwIfAborted()
      this.onBoot?.({ stage: Stage.Preflight, startedAt })
      const reloadGraceMs = await this.grace(takeover)
      if (signal.aborted || reloadGraceMs === undefined) return
      const runtime = this.create(reloadGraceMs, signal)
      const { image, storage } = await bootImage(runtime, signal, this.onBoot)
      if (signal.aborted) return
      this.image = image
      this.preloads = new AbortController()
      this.preloadFailures = 0
      this.onBoot?.({ stage: Stage.Ready, message })
      this.publish({
        phase: Phase.Ready,
        backend: runtime.filesystem.vfs.storage,
        defaults: image.defaults,
        storage,
        message,
      })
      if (options?.preload !== false && !signal.aborted) void this.warm(runtime, {}).catch(() => {})
    } catch (error) {
      await this.bootFailed(error, signal)
    }
  }

  private create(reloadGraceMs: number, signal: AbortSignal) {
    const runtime: Runtime = this.platform.createRuntime({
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
        reloadGraceMs,
        signal,
        onReleaseRequest: (request) => this.release(runtime, request),
      },
    })
    runtime.filesystem.onOwnershipLost = () => {
      if (this.runtime === runtime) void this.stop('This tab lost ownership of the workspace.')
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
    return this.save()
  }

  private save() {
    const runtime = this.runtime
    if (!runtime) return this.saving
    this.saving = this.saving.then(async () => {
      try {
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
    if (this.state.phase !== Phase.Ready || this.state.releasing || this.closing)
      return Consent.Decline
    const ended = AbortSignal.any([signal, this.lifetime.signal])
    const resume = () => {
      ended.removeEventListener('abort', resume)
      if (this.runtime !== runtime || this.closing || runtime.filesystem.ownershipLost) return
      this.update({ releasing: false })
    }
    ended.addEventListener('abort', resume, { once: true })
    this.update({ releasing: true })
    await this.save()
    if (ended.aborted) return Consent.Decline
    if (this.state.saveError) {
      resume()
      return Consent.Decline
    }
    monitorHandoff(runtime.filesystem, ended, resume)
    return Consent.Release
  }

  set output(sink: Foreground['output']) {
    this.foreground.output = sink
  }

  get attached() {
    return this.foreground.attached
  }

  resize(cols: number, rows: number) {
    this.foreground.resize(cols, rows)
  }

  writeInput(bytes: Uint8Array) {
    return this.foreground.send(bytes)
  }

  runForeground(executable: string, args: readonly string[] = [], options: LaunchOptions = {}) {
    return this.run(
      (signal) =>
        this.foreground.run(this.runtime!, this.image!, executable, args, options, signal),
      executable,
    )
  }

  async resolveDirectory(path: string, fromCwd?: string) {
    const defaults = this.requireReady().defaults
    const absolute = path.startsWith('/') ? path : `${fromCwd ?? defaults.cwd}/${path}`
    const entry = await this.runtime!.filesystem.resolvePath(absolute)
    if (!path || entry?.kind !== DIRECTORY) throw new Error(`Not a directory: ${path}`)
    return entry.path
  }

  listPrograms() {
    return this.image?.list() ?? []
  }

  async preloadDefaults(options: PreloadOptions = {}) {
    this.requireReady()
    return this.warm(this.runtime!, options)
  }

  private async warm(runtime: Runtime, options: PreloadOptions) {
    if (this.warming) return this.warming
    const { signal } = this.preloads
    const handles = runtime.programs.status()
    // A progress listener can join the pass as soon as the first worker starts.
    const pass = Promise.withResolvers<Progress>()
    this.warming = pass.promise
    try {
      pass.resolve(preload(handles, signal, options))
      const progress = await pass.promise
      if (!signal.aborted) this.preloadFailures = progress.failed
      return progress
    } finally {
      if (this.warming === pass.promise) this.warming = undefined
    }
  }

  async status() {
    const storage = await storageInfo(globalThis.navigator?.storage)
    this.requireReady()
    const handles = this.runtime!.programs.status()
    return {
      ...this.foreground.geometry,
      backend: this.state.backend!,
      loaded: handles.filter((handle) => handle.state.kind === LOADED).length,
      total: handles.length,
      preloading: Boolean(this.warming),
      preloadFailures: this.preloadFailures,
      storage,
    }
  }

  async installProgram(name: string, effectivePath?: string) {
    const image = this.requireReady()
    const pending = image.install(name, effectivePath)
    this.loads.set(pending, name)
    this.update({ loading: name })
    try {
      await pending
    } finally {
      this.loads.delete(pending)
      if (this.image === image && this.state.loading === name)
        this.update({ loading: this.loads.values().next().value })
    }
  }

  runCaptured(executable: string, args: readonly string[], options: CaptureOptions = {}) {
    return this.run((signal) => this.image!.run(executable, args, options, signal))
  }

  private requireReady() {
    if (!this.image || this.state.phase !== Phase.Ready || this.state.releasing || this.closing)
      throw new Error('Session unavailable.')
    return this.image
  }

  async run<T>(work: (signal: AbortSignal) => Promise<T>, running?: string) {
    this.requireReady()
    const abort = new AbortController()
    const done = Promise.resolve().then(() => work(abort.signal))
    this.active = { abort, done }
    this.update({ phase: Phase.Running, running })
    try {
      return await done
    } finally {
      this.active = undefined
      if (!abort.signal.aborted) await this.finishWork()
    }
  }

  private async finishWork() {
    await this.save()
    if (this.state.phase === Phase.Running && !this.closing)
      this.update({ phase: Phase.Ready, running: undefined })
  }

  private async join() {
    const stopping = this.onStopping?.()
    this.active?.abort.abort()
    await stopping
    await this.active?.done.catch(() => {})
    await this.saving
  }

  resetHome(options?: BootOptions) {
    if (this.closing) return this.closing
    if (this.transition) return this.transition
    const { phase, releasing, resetFailed } = this.state
    if (!this.runtime || releasing) return Promise.resolve()
    if (phase !== Phase.Ready && phase !== Phase.Running && !resetFailed) return Promise.resolve()
    const runtime = this.runtime
    this.preloads.abort()
    return this.begin(Phase.Resetting, () => this.reset(runtime, options))
  }

  private async reset(runtime: Runtime, options?: BootOptions) {
    const { signal } = this.lifetime
    await this.join()
    if (signal.aborted) return
    try {
      await replaceHome(runtime.filesystem, signal)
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
    await this.boot(false, options, 'Home reset.')
  }

  close() {
    return this.stop()
  }

  private stop(loss?: string) {
    if (this.closing) return this.closing
    if (this.state.phase === Phase.Closed) return Promise.resolve()
    const flush =
      !loss &&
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
        message: failure ?? loss,
        ownershipLost: Boolean(loss),
        synced: flush && !this.state.saveError,
        saveError: this.state.saveError,
      })
    })
    this.preloads.abort()
    this.lifetime.abort()
    this.publish({ phase: Phase.Closed, closing: true, saveError: this.state.saveError })
    return this.closing
  }

  private async dispose() {
    const { runtime, image } = this
    this.runtime = undefined
    this.image = undefined
    this.loads.clear()
    this.warming = undefined
    try {
      const results = await Promise.allSettled([runtime?.dispose(), image?.cancelDownloads()])
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason
      }
    } catch (error) {
      return `Could not close the workspace. ${describe(error)}`
    }
    return undefined
  }
}
