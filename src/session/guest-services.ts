import type {
  GraphicsSession,
  LazyPathRegistration,
  Runtime,
  RuntimeNetwork,
} from '@waffle-os/runtime'
import type { Attempt } from './attempt'
import type { Image, Manifest } from './catalog'
import { commandDelegate, type CommandSession, type StatusSnapshot } from './host-commands'
import { HostControlServer, type HostControlCallbacks } from './host-control'
import type { DesktopBoot } from './session-contract'
import type { LocalTerminals } from './terminals/local-terminals'
import { materializedLazySpec, registerCatalogLazyPaths } from './lazy-paths'
import { observed, SystemLoad, type ObserveLoad } from './load'
import type { Confirmation } from './ownership'
import type { PendingPrograms } from './pending'
import { ShellPrompt } from './terminals/prompt'
import { Provisioner } from './provision'
import { ShellReadiness } from './shell-startup'
import { requestPersistence, storageInfo } from './storage'
import type { TerminalGeometry } from './terminal-io'
import type { openWaylandRuntime, WaylandRuntimePort, WaylandRuntimePrefetch } from './wayland'

function ignore(): void {}

function startRuntimeService<T>(open: () => Promise<T>): Promise<T> {
  let pending: Promise<T>
  try {
    pending = open()
  } catch (error) {
    pending = Promise.reject(error)
  }
  void pending.catch(ignore)
  return pending
}

export interface ServiceWarmup extends WaylandRuntimePrefetch {
  cancel(): void
}

interface Connection {
  readonly session: CommandSession
  readonly desktop?: DesktopBoot
  readonly observeLoad?: ObserveLoad
  readonly warmup?: ServiceWarmup
  readonly waiting: AbortSignal
  current(): boolean
}

const SESSION_UNAVAILABLE = 'Session unavailable.'

/**
 * Host-side services owned by one booted runtime: image provisioning, lazy path registration,
 * Wayland runtime port, and the authenticated `/run/waffle-host.sock` server. Offline resets
 * never initialize these services.
 */
export class GuestServices {
  prompt?: ShellPrompt
  private image?: Provisioner
  private lazyRegistration?: LazyPathRegistration
  private serving?: ReturnType<Runtime['filesystem']['servePending']>
  private hostControlServer?: HostControlServer
  private waylandPort?: Promise<WaylandRuntimePort>
  private slot = Promise.resolve()

  get hostControl(): HostControlServer | undefined {
    return this.hostControlServer
  }

  get provisioner(): Provisioner | undefined {
    return this.image
  }

  get lifecycleAvailable(): boolean {
    return this.hostControlServer?.lifecycleAvailable ?? false
  }

  get wayland(): Promise<WaylandRuntimePort> | undefined {
    return this.waylandPort
  }

  mountImage(
    runtime: Runtime,
    catalog: Image,
    record: Manifest,
    held: string[],
    pending: PendingPrograms,
    onFatal: (error: Error) => void,
    signal: AbortSignal,
  ): void {
    this.prompt = new ShellPrompt(runtime.filesystem, catalog, signal)
    this.image = new Provisioner(
      runtime.filesystem,
      catalog,
      record,
      held,
      pending,
      (work) => this.exclusive(work),
      onFatal,
      (keys, nextRecord) => {
        const spec = materializedLazySpec(catalog, nextRecord, keys)
        if (spec.prefixes.length) this.lazyRegistration?.markMaterialized(spec)
      },
    )
    this.serving = runtime.filesystem.servePending(this.image.serve.bind(this.image))
    this.lazyRegistration = registerCatalogLazyPaths(runtime.filesystem, this.image)
  }

  prepareServices(runtime: Runtime, signal: AbortSignal, observeLoad?: ObserveLoad): ServiceWarmup {
    const control = new AbortController()
    const warmupSignal = AbortSignal.any([signal, control.signal])
    const network = startRuntimeService(() =>
      observed(observeLoad, SystemLoad.Network, () => runtime.network(), warmupSignal),
    )
    return {
      network,
      cancel: () => control.abort(),
    }
  }

  /** Bind both host ports to this boot before PID 1 can connect to either one. */
  async connect(runtime: Runtime, signal: AbortSignal, options: Connection) {
    const { desktop, warmup, session, observeLoad, waiting, current } = options
    const graphics =
      desktop && (await this.bootWayland(desktop.openWayland, runtime, signal, observeLoad, warmup))
    signal.throwIfAborted()
    const bound: { terminals?: LocalTerminals } = {}
    const callbacks: HostControlCallbacks = {
      commands: commandDelegate(session, waiting, current, () => desktop && bound.terminals),
      onLifecycleEvent: (event) => bound.terminals?.lifecycle(event),
      onLifecycleDisconnected: () => bound.terminals?.disconnected(),
    }
    const hostControl = await this.bindHostControl(runtime, callbacks, signal, warmup?.network)
    return { graphics, hostControl, bound }
  }

  private async bootWayland(
    open: typeof openWaylandRuntime,
    runtime: Runtime,
    signal: AbortSignal,
    observeLoad?: ObserveLoad,
    prefetched?: WaylandRuntimePrefetch,
  ): Promise<GraphicsSession | undefined> {
    const opening = open(runtime, signal, observeLoad, prefetched)
    const wayland = await opening
    this.waylandPort = opening
    signal.throwIfAborted()
    return wayland.graphics()
  }

  private async bindHostControl(
    runtime: Runtime,
    callbacks: HostControlCallbacks,
    signal: AbortSignal,
    networkPromise?: Promise<RuntimeNetwork>,
  ): Promise<HostControlServer> {
    const hostControl = await HostControlServer.bind(runtime, callbacks, signal, networkPromise)
    this.hostControlServer = hostControl
    return hostControl
  }

  afterFirstPrompt(
    ready: Promise<ShellReadiness>,
    eligible: () => boolean,
    download: boolean,
  ): void {
    const provisioner = this.image
    if (!provisioner || !eligible()) return
    void ready.then((readiness) => {
      if (readiness !== ShellReadiness.Ready || this.image !== provisioner || !eligible()) return
      void requestPersistence(globalThis.navigator)
      if (download) provisioner.start()
    })
  }

  resume(): void {
    this.image?.resume()
  }

  stopProvision(): Promise<void> | undefined {
    return this.image?.stop()
  }

  waitSlot(): Promise<void> {
    return this.slot
  }

  failBootContext(error: unknown): void {
    this.hostControlServer?.failBootContext(error)
  }

  listPrograms() {
    return this.image?.list() ?? []
  }

  async status(
    geometry: TerminalGeometry | undefined,
    backend: () => string,
    isOpen: () => boolean,
  ): Promise<StatusSnapshot> {
    const storage = await storageInfo(globalThis.navigator?.storage)
    return {
      ...geometry,
      backend: backend(),
      ...this.requireOpen(isOpen).status(),
      storage,
    }
  }

  async installProgram(
    name: string,
    waitingSignal: AbortSignal,
    callerSignal: AbortSignal | undefined,
    isOpen: () => boolean,
  ): Promise<void> {
    const image = this.requireOpen(isOpen)
    const signal = callerSignal ? AbortSignal.any([waitingSignal, callerSignal]) : waitingSignal
    await image.install(name, signal)
  }

  async cleanImages(
    confirm: Confirmation,
    waitingSignal: AbortSignal,
    callerSignal: AbortSignal | undefined,
    isOpen: () => boolean,
  ): Promise<boolean> {
    const image = this.requireOpen(isOpen)
    const signal = callerSignal ? AbortSignal.any([waitingSignal, callerSignal]) : waitingSignal
    let declined = false
    await image.cleanup(signal, async (paths) => {
      const ok = await confirm(paths)
      if (!ok) declined = true
      return ok
    })
    return !declined
  }

  async dispose(attempt: Attempt, strict: boolean): Promise<void> {
    const { hostControlServer: hostControl, lazyRegistration, serving, waylandPort } = this
    this.prompt = undefined
    this.image = undefined
    this.lazyRegistration = undefined
    this.serving = undefined
    this.hostControlServer = undefined
    this.waylandPort = undefined
    await attempt.step(() => serving?.dispose())
    await attempt.step(() => lazyRegistration?.dispose())
    await attempt.step(() => {
      const closing = hostControl?.close()
      return strict ? closing : closing?.catch(ignore)
    })
    if (!waylandPort) return
    await attempt.step(async () => {
      const closing = (await waylandPort).close()
      await (strict ? closing : closing.catch(ignore))
    })
  }

  private requireOpen(isOpen: () => boolean): Provisioner {
    if (!this.image || !isOpen()) throw new Error(SESSION_UNAVAILABLE)
    return this.image
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.slot.then(work)
    this.slot = result.then(
      () => {},
      () => {},
    )
    return result
  }
}
