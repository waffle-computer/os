import {
  stationarySession,
  type DisplayHostGpuClient,
  type WaylandRuntimePort,
} from '../session/wayland'
import {
  KeyForwardResult,
  type KeyboardClient,
  type KeyForwardResultValue,
  type LayerEntry,
  type WindowConfigure,
} from '../wm'
import type { ClipboardExportResult } from './clipboard/host'
import type { AppliedCursor } from './cursor-dom'
import { LocalOp, type AcceptedSocket } from './local-port'
import type { CompositorHostOptions } from './mounted-surface'
import type { OutputConfig } from './ports'
import type {
  CreateStationaryHost,
  RuntimeCompositorHost,
  RuntimeHostActivation,
} from './tree/runtime-host'

const INPUT_DISABLED: ClipboardExportResult = { ok: false, error: 'Compositor input disabled' }
const NO_ACTIVE_SELECTION: ClipboardExportResult = {
  ok: false,
  error: 'No active Wayland client selection',
}
const NO_PENDING_EXPORT: ClipboardExportResult = { ok: false, error: 'No pending clipboard export' }

type RuntimeHostCtor = typeof RuntimeCompositorHost
type RuntimeHostLoader = () => Promise<{ readonly RuntimeCompositorHost: RuntimeHostCtor }>
type StationaryHostLoader = () => Promise<{ readonly createStationaryHost: CreateStationaryHost }>

const defaultRuntimeLoader: RuntimeHostLoader = () => import('./tree/runtime-host')
const defaultStationaryLoader: StationaryHostLoader = () => import('./tree/host-crossing')

let runtimeLoader: RuntimeHostLoader = defaultRuntimeLoader
let stationaryLoader: StationaryHostLoader = defaultStationaryLoader
let cachedRuntime: RuntimeHostCtor | null = null
let pendingRuntime: Promise<RuntimeHostCtor> | null = null
let cachedStationary: CreateStationaryHost | null = null
let pendingStationary: Promise<CreateStationaryHost> | null = null

function loadRuntimeHost(): Promise<RuntimeHostCtor> {
  if (cachedRuntime) return Promise.resolve(cachedRuntime)
  pendingRuntime ??= runtimeLoader().then(
    ({ RuntimeCompositorHost: Ctor }) => {
      cachedRuntime = Ctor
      return Ctor
    },
    (error) => {
      pendingRuntime = null
      throw error
    },
  )
  return pendingRuntime
}

function loadStationaryHost(): Promise<CreateStationaryHost> {
  if (cachedStationary) return Promise.resolve(cachedStationary)
  pendingStationary ??= stationaryLoader().then(
    ({ createStationaryHost }) => {
      cachedStationary = createStationaryHost
      return createStationaryHost
    },
    (error) => {
      pendingStationary = null
      throw error
    },
  )
  return pendingStationary
}

/** Preloads the compositor runtime module so harnesses passing `createWorker` activate synchronously. */
export async function preloadCompositorRuntime(): Promise<void> {
  await loadRuntimeHost()
}

/** Preloads the stationary SHM output module for unit harnesses that test stationary sessions. */
export async function preloadStationaryHost(): Promise<void> {
  await loadStationaryHost()
}

export interface CompositorLoaderOverrides {
  readonly loadRuntime?: RuntimeHostLoader
  readonly loadStationary?: StationaryHostLoader
}

/** Overrides lazy module loaders for unit tests and returns a disposer restoring prior state. */
export function overrideCompositorLoadersForTest(overrides: CompositorLoaderOverrides): () => void {
  const prev = {
    runtimeLoader,
    stationaryLoader,
    cachedRuntime,
    pendingRuntime,
    cachedStationary,
    pendingStationary,
  }
  if (overrides.loadRuntime) {
    runtimeLoader = overrides.loadRuntime
    cachedRuntime = null
    pendingRuntime = null
  }
  if (overrides.loadStationary) {
    stationaryLoader = overrides.loadStationary
    cachedStationary = null
    pendingStationary = null
  }
  return () => {
    runtimeLoader = prev.runtimeLoader
    stationaryLoader = prev.stationaryLoader
    cachedRuntime = prev.cachedRuntime
    pendingRuntime = prev.pendingRuntime
    cachedStationary = prev.cachedStationary
    pendingStationary = prev.pendingStationary
  }
}

function isAcceptedSocket(value: unknown): value is AcceptedSocket {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { readonly op?: unknown }).op === LocalOp.Accepted
  )
}

function closePortQuietly(port: MessagePort): void {
  try {
    port.onmessage = null
    port.close()
  } catch {
    // Port may already be closed or transferred.
  }
}

function closeWaylandPorts(wayland: WaylandRuntimePort): void {
  closePortQuietly(wayland.listenerPort)
  closePortQuietly(wayland.readRectsPort)
}

function closeWaylandQuietly(wayland: WaylandRuntimePort): void {
  try {
    void Promise.resolve(wayland.close()).catch(() => {})
  } catch {
    // Best-effort teardown when lazy activation fails.
  }
}

export type { ClipboardExportResult } from './clipboard/host'
export type {
  CompositorDesktop,
  CompositorFrameClock,
  CompositorHostOptions,
  CompositorWmPort,
  WorkerPort,
} from './mounted-surface'

export class CompositorHost {
  readonly #options: CompositorHostOptions
  readonly #pendingAccepted: AcceptedSocket[] = []
  readonly #pendingGpuClients: DisplayHostGpuClient[] = []
  readonly #hidingDocuments = new WeakSet<Document>()
  #outputPatch: Partial<OutputConfig> | undefined
  #pendingSelection: { readonly text: string | null } | null = null
  #heldWindowId: string | null = null
  #unsubscribeGpu: (() => void) | null = null
  #runtime: RuntimeCompositorHost | null = null
  #inputEnabled: boolean
  #activating = false
  #disposed = false

  readonly keyboard: KeyboardClient = {
    acceptsInput: (target) => this.acceptsInput(target),
    ownsImeField: (windowId, target) => this.ownsImeField(windowId, target),
    keyDown: (event) => this.handleKeyDown(event),
    keyUp: (event) => this.handleKeyUp(event),
    blur: () => this.handleBlur(),
  }

  constructor(options: CompositorHostOptions) {
    this.#options = options
    this.#inputEnabled = options.inputEnabled !== false
    this.#outputPatch = options.output ? { ...options.output } : undefined
    if (options.createWorker) {
      if (this.#tryActivateSync()) return
      this.#watchTriggers()
      this.#activate()
      return
    }
    this.#watchTriggers()
  }

  get surfaceCount(): number {
    return this.#runtime?.surfaceCount ?? 0
  }

  get gpuBindingCount(): number {
    return this.#runtime?.gpuBindingCount ?? 0
  }

  get popupCount(): number {
    return this.#runtime?.popupCount ?? 0
  }

  get imeActive(): boolean {
    return this.#runtime?.imeActive ?? false
  }

  acceptsInput(target: EventTarget | null): boolean {
    return this.#runtime?.acceptsInput(target) ?? false
  }

  ownsImeField(windowId: string, target: EventTarget | null): boolean {
    return this.#runtime?.ownsImeField(windowId, target) ?? false
  }

  get focusedWindowId(): string | null {
    return this.#runtime?.focusedWindowId ?? null
  }

  get focusedConnectionGen(): number | null {
    return this.#runtime?.focusedConnectionGen ?? null
  }

  get hasPendingClipboardExport(): boolean {
    return this.#runtime?.hasPendingClipboardExport ?? false
  }

  getAppliedCursor(connectionGen: number): AppliedCursor | undefined {
    return this.#runtime?.getAppliedCursor(connectionGen)
  }

  updateOutput(output: Partial<OutputConfig>): void {
    if (this.#disposed) return
    if (this.#runtime) {
      this.#runtime.updateOutput(output)
      return
    }
    this.#outputPatch = { ...this.#outputPatch, ...output }
  }

  handleWindowConfigure(configure: WindowConfigure): void {
    this.#runtime?.handleWindowConfigure(configure)
  }

  handleWindowHeld(id: string | null): void {
    if (this.#disposed) return
    if (this.#runtime) {
      this.#runtime.handleWindowHeld(id)
      return
    }
    this.#heldWindowId = id
  }

  handleLayerDismissed(layer: LayerEntry): void {
    this.#runtime?.handleLayerDismissed(layer)
  }

  setInputEnabled(enabled: boolean): void {
    if (this.#disposed) return
    if (this.#runtime) {
      this.#runtime.setInputEnabled(enabled)
      return
    }
    this.#inputEnabled = enabled
  }

  handleBlur(): void {
    this.#runtime?.handleBlur()
  }

  canMoveWindow(windowId: string, mount: HTMLElement): boolean {
    return this.#runtime?.canMoveWindow(windowId, mount) ?? false
  }

  moveWindowToDocument(windowId: string, targetDoc: Document): Promise<boolean> {
    if (!this.#runtime) return Promise.resolve(false)
    return this.#runtime.moveWindowToDocument(windowId, targetDoc)
  }

  retireWindowSeat(windowId: string): void {
    this.#runtime?.retireWindowSeat(windowId)
  }

  restoreWindowSeat(windowId: string, focused: boolean): void {
    this.#runtime?.restoreWindowSeat(windowId, focused)
  }

  retireDocument(doc: Document, hiding = false): void {
    if (this.#disposed) return
    if (this.#runtime) {
      this.#runtime.retireDocument(doc, hiding)
      return
    }
    if (hiding) this.#hidingDocuments.add(doc)
  }

  handleWindowFocusChanged(focusedId: string | null, takeFocus = true): void {
    this.#runtime?.handleWindowFocusChanged(focusedId, takeFocus)
  }

  awaitsTextField(windowId: string): boolean {
    return this.#runtime?.awaitsTextField(windowId) ?? false
  }

  restoreWindowDomFocus(windowId: string): void {
    this.#runtime?.restoreWindowDomFocus(windowId)
  }

  handleWindowCloseRequested(windowId: string): boolean {
    return this.#runtime?.handleWindowCloseRequested(windowId) ?? false
  }

  handleLayoutReported(): void {
    this.#runtime?.handleLayoutReported()
  }

  handleKeyDown(event: KeyboardEvent): KeyForwardResultValue {
    return this.#runtime?.handleKeyDown(event) ?? KeyForwardResult.Ignored
  }

  handleKeyUp(event: KeyboardEvent): boolean {
    return this.#runtime?.handleKeyUp(event) ?? false
  }

  importHostClipboardText(text: string | null): void {
    if (this.#disposed) return
    if (this.#runtime) {
      this.#runtime.importHostClipboardText(text)
      return
    }
    if (!this.#inputEnabled) return
    this.#pendingSelection = { text }
  }

  readActiveSelectionText(mimeType?: string): Promise<ClipboardExportResult> {
    if (this.#runtime) return this.#runtime.readActiveSelectionText(mimeType)
    if (this.#disposed || !this.#inputEnabled) return Promise.resolve(INPUT_DISABLED)
    return Promise.resolve(NO_ACTIVE_SELECTION)
  }

  exportSelectionToHostClipboard(
    writeClipboard?: (text: string) => Promise<void>,
  ): Promise<ClipboardExportResult> {
    if (this.#runtime) return this.#runtime.exportSelectionToHostClipboard(writeClipboard)
    if (this.#disposed || !this.#inputEnabled) return Promise.resolve(INPUT_DISABLED)
    return Promise.resolve(NO_ACTIVE_SELECTION)
  }

  confirmPendingClipboardExport(
    writeClipboard?: (text: string) => Promise<void>,
  ): Promise<ClipboardExportResult> {
    if (this.#runtime) return this.#runtime.confirmPendingClipboardExport(writeClipboard)
    if (this.#disposed || !this.#inputEnabled) return Promise.resolve(INPUT_DISABLED)
    return Promise.resolve(NO_PENDING_EXPORT)
  }

  discardPendingClipboardExport(): void {
    this.#runtime?.discardPendingClipboardExport()
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#inputEnabled = false
    this.#detachTriggers()
    this.#clearBufferedState()
    if (this.#runtime) {
      this.#runtime.dispose()
      return
    }
    closeWaylandPorts(this.#options.wayland)
  }

  #tryActivateSync(): boolean {
    const Ctor = cachedRuntime
    if (!Ctor) return false
    const needsStationary = stationarySession()
    if (needsStationary && !cachedStationary) return false
    const createStationary = needsStationary ? (cachedStationary ?? undefined) : undefined
    const runtime = new Ctor(this.#mergedOptions(), this.#drainActivation(createStationary))
    if (this.#disposed) {
      runtime.dispose()
      return true
    }
    this.#runtime = runtime
    return true
  }

  #watchTriggers(): void {
    const port = this.#options.wayland.listenerPort
    port.onmessage = (event: MessageEvent<unknown>) => {
      this.#onListenerMessage(event.data)
    }
    port.start()
    this.#unsubscribeGpu = this.#options.wayland.onGpuClientOpen((client) => {
      this.#onGpuClientOpen(client)
    })
  }

  #detachTriggers(): void {
    try {
      this.#options.wayland.listenerPort.onmessage = null
    } catch {
      // Port may already be closed or transferred.
    }
    this.#unsubscribeGpu?.()
    this.#unsubscribeGpu = null
  }

  #clearBufferedState(): void {
    this.#pendingAccepted.length = 0
    this.#pendingGpuClients.length = 0
    this.#pendingSelection = null
    this.#heldWindowId = null
  }

  #onListenerMessage(data: unknown): void {
    if (this.#disposed || this.#runtime || !isAcceptedSocket(data)) return
    this.#pendingAccepted.push(data)
    this.#activate()
  }

  #onGpuClientOpen(client: DisplayHostGpuClient): void {
    if (this.#disposed || this.#runtime || client.signal.aborted) return
    this.#pendingGpuClients.push(client)
    this.#activate()
  }

  #activate(): void {
    if (this.#disposed || this.#runtime || this.#activating) return
    this.#activating = true
    void this.#finishActivation()
  }

  async #finishActivation(): Promise<void> {
    try {
      const needsStationary = stationarySession()
      const [Ctor, createStationary] = await Promise.all([
        loadRuntimeHost(),
        needsStationary ? loadStationaryHost() : Promise.resolve(undefined),
      ])
      if (this.#disposed) return
      this.#detachTriggers()
      const activation = this.#drainActivation(createStationary)
      const runtime = new Ctor(this.#mergedOptions(), activation)
      if (this.#disposed) {
        runtime.dispose()
        return
      }
      this.#runtime = runtime
    } catch (error) {
      if (this.#disposed) return
      this.#failActivation(error)
    } finally {
      this.#activating = false
    }
  }

  #failActivation(error: unknown): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#inputEnabled = false
    this.#detachTriggers()
    this.#clearBufferedState()
    const runtime = this.#runtime
    this.#runtime = null
    if (runtime) {
      runtime.dispose()
    } else {
      closeWaylandPorts(this.#options.wayland)
    }
    closeWaylandQuietly(this.#options.wayland)
    this.#options.onError?.(error instanceof Error ? error.message : String(error))
  }

  #mergedOptions(): CompositorHostOptions {
    return {
      ...this.#options,
      output: this.#outputPatch,
      inputEnabled: this.#inputEnabled,
    }
  }

  #drainActivation(createStationary?: CreateStationaryHost): RuntimeHostActivation {
    const accepted = this.#pendingAccepted.splice(0)
    const gpuClients = this.#pendingGpuClients.splice(0)
    const pendingSelection = this.#pendingSelection ?? undefined
    const heldWindowId = this.#heldWindowId
    this.#clearBufferedState()
    return {
      accepted: accepted.length > 0 ? accepted : undefined,
      gpuClients: gpuClients.length > 0 ? gpuClients : undefined,
      heldWindowId,
      pendingSelection,
      hidingDocuments: this.#hidingDocuments,
      createStationary,
      onStartupError: (message) => this.#failActivation(message),
    }
  }
}
