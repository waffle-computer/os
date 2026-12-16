import {
  BootOutcomeKind,
  PowerAction,
  type BootedSystem,
  type BootOutcome,
  type LazyPathRegistration,
  type Runtime,
  type RuntimeOptions,
  type RuntimeSupport,
  type WorkspaceReleaseRequest,
} from '@waffle-os/runtime'
import type { WorkspacesApi } from '@waffle-os/runtime/workspaces'
import { bootImage } from './boot'
import { BOOT_CRITICAL_FAMILIES, type Image, type Manifest } from './catalog'
import { PreviewDemos } from './demos'
import {
  type CheckpointResult,
  type HostCommandDelegate,
  type StatusSnapshot,
} from './host-commands'
import { HostControlServer, type InitLifecycleEvent } from './host-control'
import { registerCatalogLazyPaths, specForCommittedUnits } from './lazy-paths'
import type { Confirmation } from './ownership'
import { Provisioner } from './provision'
import {
  BUSY_POLICY,
  Consent,
  HaltReason,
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
import { TerminalIo, type OutputSink, type TerminalGeometry } from './terminal-io'
import { openWaylandRuntime, type WaylandRuntimePort } from './wayland'

export interface Platform {
  image: Image
  createRuntime(options: RuntimeOptions): Runtime
  probeRuntimeSupport(): Promise<RuntimeSupport>
  requestTakeover: WorkspacesApi['requestTakeover']
}

export interface HostConfirmationPort {
  confirmReset(signal: AbortSignal): Promise<boolean>
  confirmClean(paths: readonly string[], signal: AbortSignal): Promise<boolean>
}

export interface ManagedTerminalPort {
  readonly tty: string
  readonly generation: number
  readonly io: TerminalIo
  close(): Promise<void>
}

const INIT_EXECUTABLE = '/sbin/init'
const CONSOLE_TTY = '/dev/console'
const RELEASE_SHUTDOWN_TIMEOUT_MS = 1_000
const RELEASE_FORCE_CAP_MS = 1_500
const POWER_SHUTDOWN_TIMEOUT_MS = 2_000
const POWER_FORCE_BUFFER_MS = 800
const BUSY_MESSAGE = '/home/user is held by another tab'
const OWNERSHIP_LOST_MESSAGE = 'Workspace ownership was lost. Session paused.'

const REFUSAL_MESSAGE = {
  [Refusal.Unresponsive]: 'The other tab did not respond. Close it or retry.',
  [Refusal.FlushFailed]: 'The other tab could not save. Retry there first.',
  [Refusal.Declined]: 'The other tab declined. Release or power off there, then press r to retry.',
} as const

interface TrackedTerminal {
  readonly key: string
  readonly tty: string
  readonly generation: number
  readonly primary: boolean
  readonly io: TerminalIo
  handshakeDone: boolean
  pendingClose: boolean
  closed: boolean
  onExited?: () => void
  onFailed?: (error: string) => void
}

function terminalKey(tty: string, generation: number): string {
  return `${tty}#${generation}`
}

function formatInitExit(outcome: Extract<BootOutcome, { readonly kind: 'init-exited' }>): string {
  const { exit } = outcome
  if (exit.kind === 'exited') return `exit code ${exit.code}`
  if (exit.kind === 'signaled') return `signal ${exit.code}`
  return `status ${exit.status}`
}

function haltReasonForOutcome(outcome: BootOutcome): HaltReason {
  if (outcome.kind === BootOutcomeKind.INIT_EXITED) return HaltReason.InitExited
  if (outcome.kind === BootOutcomeKind.STOPPED) return HaltReason.Stopped
  if (outcome.action === PowerAction.Reboot) return HaltReason.Reboot
  if (outcome.action === PowerAction.Halt) return HaltReason.Halt
  return HaltReason.PowerOff
}

function messageForOutcome(outcome: BootOutcome): string | undefined {
  if (outcome.kind === BootOutcomeKind.INIT_EXITED) {
    return `Kernel panic: init exited (${formatInitExit(outcome)})`
  }
  return undefined
}

export class Session {
  private readonly primaryIo = new TerminalIo()
  private readonly terminals = new Map<string, TrackedTerminal>()
  private runtime?: Runtime
  private booted?: BootedSystem
  private image?: Provisioner
  private lazyRegistration?: LazyPathRegistration
  private hostControl?: HostControlServer
  private demos = new PreviewDemos()
  private waylandPort?: Awaited<ReturnType<typeof openWaylandRuntime>>
  private waylandPending?: Promise<WaylandRuntimePort>
  private waiting = new AbortController()
  private slot = Promise.resolve()
  private lifetime = new AbortController()
  private transition?: Promise<void>
  private closing?: Promise<void>
  private saving: Promise<CheckpointResult> = Promise.resolve({ ok: true })
  private snapshot: State = { phase: Phase.Closed }
  private ownerTeardown = false

  onSaveError?: (message: string) => void
  onChange?: (state: State) => void
  onStopping?: () => Promise<void>
  onReleaseRequested?: () => void
  onPrimaryExited?: () => void
  confirmations?: HostConfirmationPort

  constructor(private readonly platform: Platform) {}

  get state(): State {
    return this.snapshot
  }

  get attached(): boolean {
    return this.primaryIo.attached
  }

  get geometry(): TerminalGeometry {
    return this.primaryIo.geometry
  }

  set output(sink: OutputSink | undefined) {
    this.primaryIo.output = sink
  }

  get output(): OutputSink | undefined {
    return this.primaryIo.output
  }

  resize(cols: number, rows: number): void {
    this.primaryIo.resize(cols, rows)
  }

  writeInput(bytes: Uint8Array): Promise<void> {
    return this.primaryIo.send(bytes)
  }

  private publish(state: State): void {
    this.snapshot = state
    this.onChange?.(state)
  }

  private update(fields: Partial<State>): void {
    this.publish({ ...this.state, ...fields })
  }

  open(): Promise<void> {
    return this.start(false)
  }

  takeOver(): Promise<void> {
    if (this.state.phase !== Phase.Busy) return Promise.resolve()
    return this.start(true)
  }

  private start(takeover: boolean): Promise<void> {
    if (this.closing || this.transition || this.runtime) {
      return this.closing ?? this.transition ?? Promise.resolve()
    }
    this.lifetime = new AbortController()
    this.ownerTeardown = false
    return this.begin(Phase.Booting, () => this.boot(takeover))
  }

  private begin(phase: Phase, action: () => Promise<void>): Promise<void> {
    const pending = Promise.resolve()
      .then(action)
      .finally(() => {
        this.transition = undefined
      })
    this.transition = pending
    this.publish({ phase })
    return pending
  }

  private async requestRelease(signal: AbortSignal): Promise<boolean> {
    const result = await this.platform.requestTakeover(WORKSPACE, { signal })
    if (result.status !== TakeoverStatus.Busy) return true
    if (!signal.aborted) {
      this.publish({ phase: Phase.Busy, message: REFUSAL_MESSAGE[result.reason] })
    }
    return false
  }

  private createCommandDelegate(): HostCommandDelegate {
    return {
      status: () => this.status(),
      listPrograms: () => this.listPrograms(),
      installProgram: (name, signal) => this.installProgram(name, signal),
      cleanImages: (confirm, signal) => this.cleanImages(confirm, signal),
      checkpoint: () => this.checkpoint(),
      confirmReset: (signal) => this.confirmations?.confirmReset(signal) ?? Promise.resolve(false),
      confirmClean: (paths, signal) =>
        this.confirmations?.confirmClean(paths, signal) ?? Promise.resolve(false),
      triggerReset: () => {
        void this.resetHome()
      },
    }
  }

  private async boot(takeover: boolean, pinned?: Manifest, message?: string): Promise<void> {
    const { signal } = this.lifetime
    try {
      signal.throwIfAborted()
      checkSupport(await this.platform.probeRuntimeSupport())
      signal.throwIfAborted()
      if (takeover && !(await this.requestRelease(signal))) return
      if (signal.aborted) return

      const runtime = this.create(signal)
      const { record, held, storage } = await bootImage(
        runtime,
        this.platform.image,
        signal,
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
        (committed) => {
          this.lazyRegistration?.markMaterialized(specForCommittedUnits(committed))
        },
      )

      const bootUnits = this.platform.image.units.filter((unit) =>
        BOOT_CRITICAL_FAMILIES.includes(unit.family),
      )
      await this.image.installBootUnits(bootUnits, signal)
      signal.throwIfAborted()

      this.lazyRegistration = await registerCatalogLazyPaths(
        runtime.filesystem,
        this.image,
        this.demos,
        signal,
      )
      signal.throwIfAborted()

      const wayland = await openWaylandRuntime(runtime, signal)
      this.waylandPort = wayland
      this.waylandPending = Promise.resolve(wayland)
      const graphics = await wayland.graphics().catch(() => undefined)
      signal.throwIfAborted()

      this.hostControl = await HostControlServer.bind(
        runtime,
        {
          commands: this.createCommandDelegate(),
          onLifecycleEvent: (event) => this.handleLifecycleEvent(event),
        },
        signal,
      )
      signal.throwIfAborted()

      const boot = await runtime.boot(INIT_EXECUTABLE, {
        console: this.primaryIo.geometry,
        ...(graphics ? { graphics } : {}),
      })
      this.booted = boot
      this.primaryIo.attach(boot.console)
      const consoleReady = await boot.console.ready
      const primaryEntry: TrackedTerminal = {
        key: terminalKey(CONSOLE_TTY, consoleReady.generation),
        tty: CONSOLE_TTY,
        generation: consoleReady.generation,
        primary: true,
        io: this.primaryIo,
        handshakeDone: true,
        pendingClose: false,
        closed: false,
        onExited: () => this.onPrimaryExited?.(),
      }
      this.terminals.set(primaryEntry.key, primaryEntry)
      this.hostControl.setBootContext({
        initImageGeneration: boot.initImageGeneration,
        consoleTty: CONSOLE_TTY,
        consoleGeneration: consoleReady.generation,
      })

      void boot.result.then(
        (outcome) => this.onBootResult(runtime, boot, outcome),
        (error) => this.onBootCrash(runtime, boot, error),
      )

      this.publish({
        phase: Phase.Ready,
        backend: runtime.filesystem.vfs.storage,
        storage,
        message,
      })
      if (!pinned && !signal.aborted) this.image.start()
    } catch (error) {
      await this.bootFailed(error, signal)
    }
  }

  private create(signal: AbortSignal): Runtime {
    const runtime: Runtime = this.platform.createRuntime({
      preparedReceipts: this.platform.image.units.map((unit) => unit.receipt),
      filesystem: {
        name: WORKSPACE,
        storage: OPFS,
        onBusy: BUSY_POLICY,
        onStateChange: ({ error }) => {
          if (error && !signal.aborted && this.runtime === runtime) {
            this.update({ message: describe(error) })
          }
        },
      },
      workspaceOwnership: {
        reloadGraceMs: RELOAD_GRACE_MS,
        signal,
        onReleaseRequest: (request) => this.handleReleaseRequest(runtime, request),
      },
    })
    runtime.filesystem.onOwnershipLost = () => {
      if (this.runtime === runtime) {
        void this.stop(OWNERSHIP_LOST_MESSAGE, true, HaltReason.OwnershipLost)
      }
    }
    this.runtime = runtime
    return runtime
  }

  private async bootFailed(error: unknown, signal: AbortSignal): Promise<void> {
    this.hostControl?.failBootContext(error)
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

  private handleReleaseRequest(
    runtime: Runtime,
    { signal }: WorkspaceReleaseRequest,
  ): Promise<(typeof Consent)[keyof typeof Consent]> {
    if (this.runtime !== runtime || signal.aborted || this.closing || this.state.releasing) {
      return Promise.resolve(Consent.Decline)
    }
    // Live PID 1 / shell sessions NEVER auto-release; show deliberate host consent bar in Tab A.
    if (this.booted && this.state.phase === Phase.Ready) {
      this.onReleaseRequested?.()
      return Promise.resolve(Consent.Decline)
    }
    return Promise.resolve(Consent.Decline)
  }

  async releaseWorkspace(): Promise<void> {
    if (this.closing) return this.closing
    if (!this.runtime || this.state.phase !== Phase.Ready) return
    this.ownerTeardown = true
    this.update({ releasing: true })
    this.closing = Promise.resolve().then(async () => {
      await this.transition
      await this.shutdownGuest(
        PowerAction.PowerOff,
        RELEASE_SHUTDOWN_TIMEOUT_MS,
        RELEASE_FORCE_CAP_MS,
      )
      const saved = await this.save()
      const failure = await this.dispose()
      this.closing = undefined
      if (!saved.ok) {
        this.publish({
          phase: Phase.Closed,
          haltReason: HaltReason.Stopped,
          message: saved.error,
          saveError: saved.error,
          synced: false,
        })
        return
      }
      if (failure) {
        this.publish({
          phase: Phase.Closed,
          haltReason: HaltReason.Stopped,
          message: failure,
          synced: false,
        })
        return
      }
      this.publish({
        phase: Phase.Closed,
        haltReason: HaltReason.Released,
        synced: true,
      })
    })
    this.waiting.abort()
    this.lifetime.abort()
    return this.closing
  }

  private onBootResult(runtime: Runtime, boot: BootedSystem, outcome: BootOutcome): void {
    if (this.runtime !== runtime || this.booted !== boot || this.ownerTeardown || this.closing) {
      return
    }
    const reason = haltReasonForOutcome(outcome)
    const message = messageForOutcome(outcome)
    void this.finishGuestExit(reason, message)
  }

  private onBootCrash(runtime: Runtime, boot: BootedSystem, error: unknown): void {
    if (this.runtime !== runtime || this.booted !== boot || this.ownerTeardown || this.closing) {
      return
    }
    void this.finishGuestExit(HaltReason.InitExited, `Kernel panic: ${describe(error)}`)
  }

  private finishGuestExit(haltReason: HaltReason, message?: string): Promise<void> {
    return this.runClose({
      flush: true,
      haltReason,
      message,
      teardown: () => this.joinHostResources(),
    })
  }

  private handleLifecycleEvent(event: InitLifecycleEvent): void {
    const key = terminalKey(event.tty, event.generation)
    const entry = this.terminals.get(key)
    if (!entry) return
    if (event.event === 'tty-started') {
      entry.handshakeDone = true
      if (entry.pendingClose) void this.closeTrackedTerminal(entry)
      return
    }
    if (event.event === 'tty-failed') {
      entry.handshakeDone = true
      this.terminals.delete(key)
      void entry.io.closeAndDrain().finally(() => {
        entry.onFailed?.(event.error)
        entry.onExited?.()
      })
      return
    }
    entry.handshakeDone = true
    this.terminals.delete(key)
    void entry.io.closeAndDrain().finally(() => {
      entry.onExited?.()
    })
  }

  private async closeTrackedTerminal(entry: TrackedTerminal): Promise<void> {
    if (entry.closed) return
    if (!entry.handshakeDone) {
      entry.pendingClose = true
      return
    }
    entry.closed = true
    this.terminals.delete(entry.key)
    await entry.io.closeAndDrain()
    await this.hostControl?.sendCloseTty(entry.tty, entry.generation)
  }

  async closePrimaryTerminal(): Promise<void> {
    for (const entry of this.terminals.values()) {
      if (entry.primary) {
        await this.closeTrackedTerminal(entry)
        return
      }
    }
  }

  async openExtraTerminal(
    geometry: TerminalGeometry,
    callbacks: {
      readonly output: OutputSink
      readonly onExited: () => void
      readonly onFailed?: (error: string) => void
    },
  ): Promise<ManagedTerminalPort | null> {
    const boot = this.booted
    const hostControl = this.hostControl
    if (!boot || !hostControl || this.closing || this.state.releasing) return null
    if (this.state.phase !== Phase.Ready) return null

    const tty = boot.openTerminal(geometry)
    let ready: { readonly slavePath: string; readonly generation: number }
    try {
      ready = await tty.ready
    } catch {
      tty.close()
      return null
    }
    if (this.booted !== boot || this.closing || this.state.releasing) {
      tty.close()
      return null
    }
    const io = new TerminalIo(geometry)
    io.output = callbacks.output
    io.attach(tty)
    const key = terminalKey(ready.slavePath, ready.generation)
    const entry: TrackedTerminal = {
      key,
      tty: ready.slavePath,
      generation: ready.generation,
      primary: false,
      io,
      handshakeDone: false,
      pendingClose: false,
      closed: false,
      onExited: callbacks.onExited,
      onFailed: callbacks.onFailed,
    }
    this.terminals.set(key, entry)
    await hostControl.sendOpenTty(ready.slavePath, ready.generation)
    return {
      tty: ready.slavePath,
      generation: ready.generation,
      io,
      close: () => this.closeTrackedTerminal(entry),
    }
  }

  async requestPowerAction(
    mode: PowerAction,
    timeoutMs = POWER_SHUTDOWN_TIMEOUT_MS,
  ): Promise<void> {
    const boot = this.booted
    if (!boot || this.closing) return
    const sent = await this.hostControl?.sendShutdown(mode, timeoutMs)
    if (!sent) {
      await boot.forceStop().catch(() => {})
      return
    }
    const timer = setTimeout(() => {
      if (this.booted === boot) void boot.forceStop().catch(() => {})
    }, timeoutMs + POWER_FORCE_BUFFER_MS)
    try {
      await boot.result.catch(() => {})
    } finally {
      clearTimeout(timer)
    }
  }

  async checkpoint(): Promise<CheckpointResult> {
    const { phase, releasing } = this.state
    if (releasing || this.closing || !this.runtime || phase !== Phase.Ready) {
      return { ok: false, error: 'Session unavailable.' }
    }
    const result = await this.save()
    if (result.ok && !this.state.releasing && !this.closing && this.state.phase === Phase.Ready) {
      this.image?.resume()
    }
    return result
  }

  private save(): Promise<CheckpointResult> {
    const runtime = this.runtime
    if (!runtime) return Promise.resolve({ ok: false, error: 'Session unavailable.' })
    this.saving = this.saving.then(async (): Promise<CheckpointResult> => {
      if (runtime.filesystem.ownershipLost) {
        return { ok: false, error: OWNERSHIP_LOST_MESSAGE }
      }
      try {
        await runtime.filesystem.flush()
        this.update({ saveError: undefined })
        return { ok: true }
      } catch (error) {
        const saveError = `Could not save. ${describe(error)}`
        this.update({ saveError })
        if (this.state.phase !== Phase.Closed) this.onSaveError?.(saveError)
        return { ok: false, error: saveError }
      }
    })
    return this.saving
  }

  openWayland(): Promise<WaylandRuntimePort> {
    if (this.waylandPending) return this.waylandPending
    const runtime = this.runtime
    if (!runtime || this.closing || this.state.releasing || this.state.phase !== Phase.Ready) {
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

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.slot.then(work)
    this.slot = result.then(
      () => {},
      () => {},
    )
    return result
  }

  listPrograms() {
    return this.image?.list() ?? []
  }

  async status(geometry = this.primaryIo.geometry): Promise<StatusSnapshot> {
    const storage = await storageInfo(globalThis.navigator?.storage)
    return {
      ...geometry,
      backend: this.state.backend!,
      ...this.requireOpen().status(),
      storage,
    }
  }

  async installProgram(name: string, callerSignal?: AbortSignal): Promise<void> {
    const image = this.requireOpen()
    const signal = callerSignal
      ? AbortSignal.any([this.waiting.signal, callerSignal])
      : this.waiting.signal
    await image.install(name, signal)
  }

  async cleanImages(confirm: Confirmation, callerSignal?: AbortSignal): Promise<boolean> {
    const image = this.requireOpen()
    const before = image.held.length
    if (before === 0) return true
    const signal = callerSignal
      ? AbortSignal.any([this.waiting.signal, callerSignal])
      : this.waiting.signal
    let declined = false
    await image.cleanup(signal, async (paths) => {
      const ok = await confirm(paths)
      if (!ok) declined = true
      return ok
    })
    return !declined
  }

  private requireOpen(): Provisioner {
    const { phase, releasing } = this.state
    if (!this.image || releasing || this.closing || phase !== Phase.Ready) {
      throw new Error('Session unavailable.')
    }
    return this.image
  }

  private async stopBootedSystem(
    boot: BootedSystem,
    mode: PowerAction,
    timeoutMs: number,
    forceCapMs: number,
  ): Promise<void> {
    const sent = await this.hostControl?.sendShutdown(mode, timeoutMs)
    if (!sent) {
      await boot.forceStop().catch(() => {})
      return
    }
    const timer = setTimeout(() => {
      void boot.forceStop().catch(() => {})
    }, forceCapMs)
    try {
      await boot.result.catch(() => {})
    } finally {
      clearTimeout(timer)
    }
  }

  private async shutdownGuest(
    mode: PowerAction,
    timeoutMs: number,
    forceCapMs: number,
  ): Promise<void> {
    const boot = this.booted
    await this.joinHostResources(
      boot ? () => this.stopBootedSystem(boot, mode, timeoutMs, forceCapMs) : undefined,
    )
  }

  private async joinHostResources(stopBoot?: () => Promise<void>): Promise<void> {
    this.waiting.abort()
    const provision = this.image?.stop()
    await this.onStopping?.()
    if (stopBoot) await stopBoot()
    await Promise.allSettled(
      Array.from(this.terminals.values(), (entry) => entry.io.closeAndDrain()),
    )
    this.terminals.clear()
    await provision
    await this.slot
    await this.saving.catch(() => {})
  }

  resetHome(): Promise<void> {
    if (this.closing) return this.closing
    if (this.transition) return this.transition
    const { phase, releasing, resetFailed } = this.state
    if (!this.runtime || releasing) return Promise.resolve()
    if (phase !== Phase.Ready && !resetFailed) return Promise.resolve()
    const runtime = this.runtime
    this.ownerTeardown = true
    this.waiting.abort()
    return this.begin(Phase.Resetting, () => this.reset(runtime))
  }

  private async reset(runtime: Runtime): Promise<void> {
    const { signal } = this.lifetime
    await this.shutdownGuest(PowerAction.Reboot, RELEASE_SHUTDOWN_TIMEOUT_MS, RELEASE_FORCE_CAP_MS)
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
    if (failure) {
      this.publish({ phase: Phase.Failed, message: failure })
      return
    }
    this.ownerTeardown = false
    this.publish({ phase: Phase.Booting })
    await this.boot(false, record, 'Home reset.')
  }

  close(): Promise<void> {
    return this.stop()
  }

  private stop(
    reason?: string,
    ownershipLost = false,
    haltReason: HaltReason = HaltReason.PowerOff,
  ): Promise<void> {
    if (this.state.phase === Phase.Closed) return this.closing ?? Promise.resolve()
    const flush = !reason && !this.state.releasing && this.state.phase === Phase.Ready
    return this.runClose({
      flush,
      haltReason,
      message: reason,
      ownershipLost,
      preserveSaveError: true,
      teardown: async () => {
        if (ownershipLost || reason) {
          await this.joinHostResources()
          await this.booted?.forceStop().catch(() => {})
          return
        }
        await this.shutdownGuest(
          PowerAction.PowerOff,
          POWER_SHUTDOWN_TIMEOUT_MS,
          POWER_SHUTDOWN_TIMEOUT_MS + POWER_FORCE_BUFFER_MS,
        )
      },
    })
  }

  private runClose(options: {
    flush: boolean
    haltReason: HaltReason
    message?: string
    ownershipLost?: boolean
    preserveSaveError?: boolean
    teardown: () => Promise<void>
  }): Promise<void> {
    if (this.closing) return this.closing
    this.ownerTeardown = true
    this.closing = Promise.resolve().then(async () => {
      await this.transition
      await options.teardown()
      const saved: CheckpointResult = options.flush ? await this.save() : { ok: true }
      const failure = await this.dispose()
      this.closing = undefined
      const priorError = options.preserveSaveError ? this.state.saveError : undefined
      this.publish({
        phase: Phase.Closed,
        haltReason: options.haltReason,
        message: failure ?? options.message,
        ownershipLost: options.ownershipLost ?? false,
        synced: options.flush && saved.ok && !failure,
        saveError: saved.ok ? priorError : saved.error,
      })
    })
    this.waiting.abort()
    this.lifetime.abort()
    this.publish({ phase: Phase.Closed, closing: true, saveError: this.state.saveError })
    return this.closing
  }

  private async dispose(): Promise<string | undefined> {
    const { runtime, hostControl, lazyRegistration, waylandPort, waylandPending } = this
    this.runtime = undefined
    this.booted = undefined
    this.image = undefined
    this.lazyRegistration = undefined
    this.hostControl = undefined
    this.demos = new PreviewDemos()
    this.waylandPort = undefined
    this.waylandPending = undefined
    this.terminals.clear()
    lazyRegistration?.dispose()
    await hostControl?.close().catch(() => {})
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
