import type {
  GraphicsSession,
  LazyPathRegistration,
  Runtime,
  RuntimeNetwork,
} from '@waffle-os/runtime'
import type { Attempt } from './attempt'
import type { Image, Manifest } from './catalog'
import { PreviewDemos } from './demos'
import type { HostCommandDelegate, StatusSnapshot } from './host-commands'
import { HostControlServer, type InitLifecycleEvent } from './host-control'
import { materializedLazySpec, registerCatalogLazyPaths } from './lazy-paths'
import { SystemLoad, type ObserveLoad } from './load'
import type { Confirmation } from './ownership'
import type { PendingPrograms } from './pending'
import { Background, Provisioner } from './provision'
import type { ShellStarts } from './shell-startup'
import { storageInfo } from './storage'
import type { TerminalGeometry } from './terminal-io'
import { openWaylandRuntime, type WaylandRuntimePort, type WaylandRuntimePrefetch } from './wayland'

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

const SESSION_UNAVAILABLE = 'Session unavailable.'

/**
 * Host-side services owned by one booted runtime: image provisioning, lazy path registration,
 * Wayland runtime port, and the authenticated `/run/waffle-host.sock` server. Offline resets
 * never initialize these services.
 */
export class GuestServices {
  private image?: Provisioner
  private lazyRegistration?: LazyPathRegistration
  private serving?: ReturnType<Runtime['filesystem']['servePending']>
  private hostControlServer?: HostControlServer
  private demos = new PreviewDemos()
  private waylandPort?: Awaited<ReturnType<typeof openWaylandRuntime>>
  private waylandOpening?: Promise<WaylandRuntimePort>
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

  get waylandPending(): Promise<WaylandRuntimePort> | undefined {
    return this.waylandOpening
  }

  async mountImage(
    runtime: Runtime,
    catalog: Image,
    record: Manifest,
    held: string[],
    pending: PendingPrograms,
    signal: AbortSignal,
    onFatal: (error: Error) => void,
  ): Promise<void> {
    this.demos = new PreviewDemos()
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
    this.lazyRegistration = await registerCatalogLazyPaths(
      runtime.filesystem,
      this.image,
      this.demos,
      signal,
    )
  }

  prepareServices(runtime: Runtime, signal: AbortSignal, observeLoad?: ObserveLoad): ServiceWarmup {
    const control = new AbortController()
    const warmupSignal = AbortSignal.any([signal, control.signal])
    const network = startRuntimeService(() =>
      observeLoad
        ? observeLoad(SystemLoad.Network, () => runtime.network(), warmupSignal)
        : runtime.network(),
    )
    return {
      network,
      cancel: () => control.abort(),
    }
  }

  async bootWayland(
    runtime: Runtime,
    signal: AbortSignal,
    observeLoad?: ObserveLoad,
    prefetched?: WaylandRuntimePrefetch,
  ): Promise<GraphicsSession | undefined> {
    const wayland = await openWaylandRuntime(runtime, signal, observeLoad, prefetched)
    this.waylandPort = wayland
    this.waylandOpening = Promise.resolve(wayland)
    return wayland.graphics().catch(() => undefined)
  }

  openWayland(
    runtime: Runtime,
    signal: AbortSignal,
    observeLoad: ObserveLoad | undefined,
    isClosed: () => boolean,
  ): Promise<WaylandRuntimePort> {
    const opening = openWaylandRuntime(runtime, signal, observeLoad).then(
      async (port) => {
        if (isClosed()) {
          await port.close()
          throw new Error('Session closed while opening Wayland runtime.')
        }
        this.waylandPort = port
        return port
      },
      (error) => {
        if (this.waylandOpening === opening) this.waylandOpening = undefined
        throw error
      },
    )
    this.waylandOpening = opening
    return opening
  }

  async bindHostControl(
    runtime: Runtime,
    commands: HostCommandDelegate,
    onLifecycleEvent: (event: InitLifecycleEvent) => void,
    onLifecycleDisconnected: () => void,
    signal: AbortSignal,
    networkPromise?: Promise<RuntimeNetwork>,
  ): Promise<HostControlServer> {
    const hostControl = await HostControlServer.bind(
      runtime,
      { commands, onLifecycleEvent, onLifecycleDisconnected },
      signal,
      networkPromise,
    )
    this.hostControlServer = hostControl
    return hostControl
  }

  /** The first commands download at the first prompt, and the rest once the start is over. */
  scheduleBackgroundDownloads(starts: ShellStarts, eligible: () => boolean): void {
    const provisioner = this.image
    if (!provisioner) return
    const start = (scope: Background) => {
      if (this.image === provisioner && eligible()) provisioner.start(scope)
    }
    void starts.firstReady.then(() => start(Background.FirstCommands))
    void starts.over.then(() => start(Background.All))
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
    geometry: TerminalGeometry,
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
    if (image.held.length === 0) return true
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
    const {
      hostControlServer: hostControl,
      lazyRegistration,
      serving,
      waylandPort,
      waylandOpening,
    } = this
    this.image = undefined
    this.lazyRegistration = undefined
    this.serving = undefined
    this.hostControlServer = undefined
    this.demos = new PreviewDemos()
    this.waylandPort = undefined
    this.waylandOpening = undefined
    await attempt.step(() => serving?.dispose())
    await attempt.step(() => lazyRegistration?.dispose())
    await attempt.step(() => {
      const closing = hostControl?.close()
      return strict ? closing : closing?.catch(ignore)
    })
    await attempt.step(async () => {
      const wayland = waylandPort ?? (await waylandOpening?.catch(() => undefined))
      const closing = wayland?.close()
      await (strict ? closing : closing?.catch(ignore))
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
