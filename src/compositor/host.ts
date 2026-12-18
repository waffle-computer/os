import type {
  DisplayFormatValue,
  DisplayHost,
  DisplayHostShmFrame,
  DisplayHostSurface,
  WaylandRuntimePort,
} from '../session/wayland'
import {
  DEFAULT_CONSTRAINTS,
  DEFAULT_WINDOW_STATE,
  DismissReason,
  KeyForwardResult,
  KeyboardStateTracker,
  LayerKind,
  mapKeyboardCodeToEvdev,
  NO_CONFIGURE,
  WindowKind,
  WindowStateKey,
  WmCommandKind,
  type KeyForwardResultValue,
  type LayerEntry,
  type ResizeEdgeValue,
  type Size,
  type WindowConstraints,
  type WindowStateFlagValue,
  type WindowStateKeyValue,
  type WindowStateSet,
  type WmCommand,
} from '../wm'
import { CursorDomController, type AppliedCursor } from './cursor-dom'
import { GpuHost } from './gpu-host'
import { ImeBridge } from './ime-bridge'
import { PointerLockController } from './pointer-lock'
import { PopupLayer, type MountedPopup } from './popup-layer'
import {
  DEFAULT_OUTPUT_CONFIG,
  type OutputConfig,
  type TextInputStateEvent,
  type ToplevelRegistration,
  type ToplevelStateSnapshot,
} from './ports'
import { WlKeyboardKeyState } from './protocol/enums'
import { SurfaceInput, type InputHit } from './surface-input'
import { SurfaceTrees, type Placement } from './surface-tree'
import { surfaceKey, SurfaceTurns } from './surface-turns'
import {
  WorkerInType,
  WorkerOutType,
  type CursorImagePayload,
  type SurfaceCommitPayload,
  type WorkerInMessage,
  type WorkerOutMessage,
} from './worker-protocol'

const FULL_REFRESH_CODE = 'full-refresh-required'
const DEFAULT_CLIPBOARD_MIME = 'text/plain;charset=utf-8'
const BROWSER_DEFAULT_CHORD_CODES = new Set([
  'KeyC',
  'KeyV',
  'KeyX',
  'KeyT',
  'KeyW',
  'KeyR',
  'KeyL',
  'KeyN',
])

interface PendingPasteKey {
  readonly connectionGen: number
  readonly timeMs: number
  readonly evdev: number
  readonly depressed: number
  readonly latched: number
  readonly locked: number
  readonly group: number
  readonly timer: ReturnType<typeof setTimeout>
}

export interface WorkerPort {
  onmessage: ((event: MessageEvent<WorkerOutMessage>) => void) | null
  onerror: ((event: ErrorEvent) => void) | null
  postMessage(message: WorkerInMessage, transfer?: Transferable[]): void
  terminate(): void
}

/** The window manager as the compositor sees it. */
export interface CompositorWmPort {
  run(commands: readonly WmCommand[]): void
  registerMount(id: string, element: HTMLElement): void
  unregisterMount(id: string): void
  registerLayerElement(layerId: string, element: HTMLElement, signal: AbortSignal): void
  /** Starts a client-requested move (`edge === null`) or resize on a still-pressed pointer. */
  adopt(windowId: string, edge: ResizeEdgeValue | null): boolean
}

export interface CompositorHostOptions {
  readonly container: HTMLElement
  readonly overlayRoot?: HTMLElement
  readonly wm: CompositorWmPort
  readonly wayland: WaylandRuntimePort
  readonly output?: Partial<OutputConfig>
  readonly webGpuCapable?: boolean
  readonly createWorker?: () => WorkerPort
  readonly onClipboardStatus?: (message: string) => void
  readonly onClipboardPending?: (hasPending: boolean) => void
  readonly onError?: (message: string) => void
}

interface MountedSurface {
  readonly key: string
  readonly connectionGen: number
  readonly surfaceId: number
  readonly surfaceIncarnation: number
  readonly canvas: HTMLCanvasElement
  readonly displaySurface: DisplayHostSurface
  /** Set before its display surface is disposed, which cancels its presents in flight. */
  disposed: boolean
  logicalWidth: number
  logicalHeight: number
}

/** The surface a canvas belongs to, and the size to make it. */
type CanvasRequest = Pick<
  SurfaceCommitPayload,
  'connectionGen' | 'surfaceId' | 'surfaceIncarnation' | 'logicalWidth' | 'logicalHeight'
>

/** One surface's part in a present. */
interface PresentedSurface {
  readonly payload: SurfaceCommitPayload
  readonly surface: MountedSurface
  readonly frame: DisplayHostShmFrame
}

interface MountedWindow {
  readonly key: string
  readonly windowId: string
  readonly connectionGen: number
  readonly toplevelId: number
  readonly surfaceId: number
  readonly surfaceIncarnation: number
  readonly surfaceHost: HTMLElement
  snapshot: ToplevelStateSnapshot
  logicalWidth: number
  logicalHeight: number
  /** Which of the window manager's configures the last commit answered. */
  answers: number
  mapped: boolean
  /** State requests accumulated until the window maps. */
  requested: WindowStateSet
  stateReply: boolean
  restoreKey: string | null
}

/** A window or popup: its surface, and the element that holds the canvases of the surface's tree. */
type SurfaceRoot = Pick<
  MountedWindow | MountedPopup,
  'connectionGen' | 'surfaceId' | 'surfaceIncarnation' | 'surfaceHost'
>

export interface ClipboardExportResult {
  readonly ok: boolean
  readonly denied?: boolean
  readonly text?: string
  readonly error?: string
}

function payloadKey(payload: CanvasRequest): string {
  return surfaceKey(payload.connectionGen, payload.surfaceId, payload.surfaceIncarnation)
}

function toplevelKey(connectionGen: number, toplevelId: number): string {
  return `${connectionGen}:${toplevelId}`
}

function windowIdFor(connectionGen: number, toplevelId: number): string {
  return `wl-${connectionGen}-${toplevelId}`
}

function toShmFrame(payload: SurfaceCommitPayload): DisplayHostShmFrame | null {
  if (!payload.pixels) return null
  const format = payload.format as DisplayFormatValue
  if (payload.fullFrame) {
    return {
      width: payload.bufferWidth,
      height: payload.bufferHeight,
      format,
      pixels: payload.pixels,
      stride: payload.bufferWidth * 4,
    }
  }
  return {
    width: payload.bufferWidth,
    height: payload.bufferHeight,
    format,
    pixels: payload.pixels,
    packedRects: payload.packedRects,
  }
}

function isFullRefreshError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === FULL_REFRESH_CODE
  )
}

function toplevelTitle(snapshot: ToplevelStateSnapshot): string {
  return snapshot.title || snapshot.appId || 'Wayland Window'
}

function toplevelConstraints(snapshot: ToplevelStateSnapshot): WindowConstraints {
  return {
    minWidth: snapshot.minWidth || DEFAULT_CONSTRAINTS.minWidth,
    minHeight: snapshot.minHeight || DEFAULT_CONSTRAINTS.minHeight,
    maxWidth: snapshot.maxWidth,
    maxHeight: snapshot.maxHeight,
  }
}

function parentWindowId(snapshot: ToplevelStateSnapshot): string | null {
  const parent = snapshot.parentToplevelId
  return parent === null ? null : windowIdFor(snapshot.connectionGen, parent)
}

function sameToplevelMetadata(a: ToplevelStateSnapshot, b: ToplevelStateSnapshot): boolean {
  return (
    a.title === b.title &&
    a.appId === b.appId &&
    a.parentToplevelId === b.parentToplevelId &&
    a.minWidth === b.minWidth &&
    a.minHeight === b.minHeight &&
    a.maxWidth === b.maxWidth &&
    a.maxHeight === b.maxHeight
  )
}

/** One layer per connection's grabbed popup chain, matching `DismissPopups(connectionGen)`. */
function popupChainLayer(connectionGen: number): LayerEntry {
  return {
    id: `popup-chain:${connectionGen}`,
    kind: LayerKind.PopupChain,
    parentId: null,
    connectionGen,
    holdsFocus: false,
    dismissOnEscape: true,
    dismissOnOutside: true,
  }
}

/** `wl:<app id>:<n>` with the smallest `n` no mapped window of that app holds; none without an app id. */
function waylandRestoreKey(appId: string, taken: ReadonlySet<string>): string | null {
  if (!appId) return null
  for (let ordinal = 1; ; ordinal++) {
    const key = `wl:${appId}:${ordinal}`
    if (!taken.has(key)) return key
  }
}

function isGestureDenial(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return (
    error.name === 'NotAllowedError' || /denied|permission|gesture|activation/i.test(error.message)
  )
}

export class CompositorHost {
  readonly #wayland: WaylandRuntimePort
  readonly #gpu: GpuHost
  readonly #worker: WorkerPort
  readonly #wm: CompositorWmPort
  readonly #onClipboardStatus?: (message: string) => void
  readonly #onClipboardPending?: (hasPending: boolean) => void
  readonly #onError?: (message: string) => void
  readonly #windows = new Map<string, MountedWindow>()
  readonly #windowById = new Map<string, MountedWindow>()
  readonly #windowBySurface = new Map<string, MountedWindow>()
  /** A canvas belongs to its surface: it outlives the window that shows it. */
  readonly #surfaces = new Map<string, MountedSurface>()
  /** Where each surface is. Windows and popups are roots, opened with the element for canvases. */
  readonly #trees = new SurfaceTrees<HTMLElement>((key, placement) =>
    this.#placeCanvas(key, placement),
  )
  /** The input of each open window and popup, by its surface. */
  readonly #inputs = new Map<string, SurfaceInput>()
  readonly #turns = new SurfaceTurns()
  readonly #selectionWaiters = new Map<
    number,
    (res: { readonly ok: boolean; readonly text?: string; readonly error?: string }) => void
  >()
  readonly #textInputStates = new Map<number, TextInputStateEvent>()
  readonly #keyboard = new KeyboardStateTracker()
  readonly #cursors = new CursorDomController()
  readonly #ime: ImeBridge
  readonly #popups: PopupLayer
  /** Per popup root: unregisters it from its connection's chain layer. */
  readonly #popupLayerElements = new Map<string, AbortController>()
  readonly #pointerLock: PointerLockController
  readonly #abort = new AbortController()
  #displayPromise: Promise<DisplayHost> | null = null
  #display: DisplayHost | null = null
  #focusedWayland: MountedWindow | null = null
  #pendingClipboardText: string | null = null
  #pendingPasteKey: PendingPasteKey | null = null
  #nextSelectionReqId = 1
  #frameNeeded = false
  #rafId: number | null = null
  #disposed = false

  constructor(options: CompositorHostOptions) {
    this.#wayland = options.wayland
    this.#wm = options.wm
    this.#onClipboardStatus = options.onClipboardStatus
    this.#onClipboardPending = options.onClipboardPending
    this.#onError = options.onError

    const overlayRoot = options.overlayRoot ?? options.container.ownerDocument.body
    this.#ime = new ImeBridge(overlayRoot, {
      onCommit: (connectionGen, commit) => {
        if (this.#disposed) return
        this.#worker.postMessage({ type: WorkerInType.TextInputCommit, connectionGen, commit })
      },
    })
    this.#popups = new PopupLayer(overlayRoot, (connectionGen, surfaceId) =>
      this.#resolveSurfaceOrigin(connectionGen, surfaceId),
    )

    this.#pointerLock = new PointerLockController(
      options.container.ownerDocument,
      (target, outcome) => {
        if (this.#disposed) return
        this.#worker.postMessage({
          type: WorkerInType.PointerLockOutcome,
          connectionGen: target.connectionGen,
          token: target.token,
          outcome,
        })
      },
      this.#abort.signal,
    )

    const createWorker =
      options.createWorker ??
      (() => new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' }))
    this.#worker = createWorker()
    this.#gpu = new GpuHost(
      (message) => this.#worker.postMessage(message),
      async (target) => {
        const mounted = await this.#mountSurface({
          ...target,
          logicalWidth: 1,
          logicalHeight: 1,
        })
        return mounted?.displaySurface
      },
    )
    this.#abort.signal.addEventListener(
      'abort',
      this.#wayland.onGpuClientOpen((client) => this.#gpu.opened(client)),
    )
    this.#worker.onmessage = (event) => {
      this.#handleWorkerMessage(event.data)
    }
    this.#worker.onerror = (event) => {
      this.#onError?.(event.message || 'Compositor worker error')
    }

    const output: OutputConfig = {
      ...DEFAULT_OUTPUT_CONFIG,
      width: Math.max(1, Math.round(options.output?.width ?? window.innerWidth)),
      height: Math.max(1, Math.round(options.output?.height ?? window.innerHeight)),
      scale: Math.max(1, options.output?.scale ?? (window.devicePixelRatio || 1)),
      ...options.output,
    }
    this.#worker.postMessage(
      {
        type: WorkerInType.Init,
        webGpuCapable:
          options.webGpuCapable ?? (typeof navigator !== 'undefined' && 'gpu' in navigator),
        listenerPort: options.wayland.listenerPort,
        readRectsPort: options.wayland.readRectsPort,
        keymapHandle: options.wayland.keymapHandle,
        keymapSize: options.wayland.keymapSize,
        output,
      },
      [options.wayland.listenerPort, options.wayland.readRectsPort],
    )
    this.#bindGlobalListeners(options.container.ownerDocument)
  }

  get surfaceCount(): number {
    return this.#surfaces.size
  }

  get gpuBindingCount(): number {
    return this.#gpu.bindingCount
  }

  get popupCount(): number {
    return this.#popups.count
  }

  get imeElement(): HTMLTextAreaElement {
    return this.#ime.element
  }

  get focusedWindowId(): string | null {
    return this.#focusedWayland?.windowId ?? null
  }

  get focusedConnectionGen(): number | null {
    return this.#focusedWayland?.connectionGen ?? null
  }

  get hasPendingClipboardExport(): boolean {
    return this.#pendingClipboardText !== null
  }

  getAppliedCursor(connectionGen: number): AppliedCursor | undefined {
    return this.#cursors.getApplied(connectionGen)
  }

  updateOutput(output: Partial<OutputConfig>): void {
    if (this.#disposed) return
    this.#worker.postMessage({ type: WorkerInType.OutputUpdate, output })
  }

  closeToplevel(connectionGen: number, toplevelId: number): void {
    if (this.#disposed) return
    this.#worker.postMessage({ type: WorkerInType.CloseToplevel, connectionGen, toplevelId })
  }

  handleWindowConfigure(
    windowId: string,
    size: Size,
    states: readonly WindowStateFlagValue[],
    force: boolean,
    serial: number,
  ): void {
    if (this.#disposed) return
    const win = this.#windowById.get(windowId)
    if (!win) return
    this.#worker.postMessage({
      type: WorkerInType.ConfigureToplevel,
      connectionGen: win.connectionGen,
      toplevelId: win.toplevelId,
      width: size.width,
      height: size.height,
      states,
      force,
      wmSerial: serial,
    })
  }

  /** A grabbed popup chain was dismissed by Escape or an outside press. */
  handleLayerDismissed(layer: LayerEntry): void {
    if (this.#disposed || layer.kind !== LayerKind.PopupChain) return
    if (layer.connectionGen === null) return
    this.#worker.postMessage({
      type: WorkerInType.DismissPopups,
      connectionGen: layer.connectionGen,
    })
  }

  /** The page lost focus: release the focused client's held keys and pending transfers. */
  handleBlur(): void {
    if (this.#disposed) return
    this.#clearPendingPasteKey()
    if (this.#focusedWayland) this.#releaseHeldKeysOn(this.#focusedWayland.connectionGen)
    this.#worker.postMessage({ type: WorkerInType.CancelSelectionTransfers })
  }

  handleWindowFocusChanged(focusedId: string | null): void {
    if (this.#disposed) return
    const next = focusedId ? (this.#windowById.get(focusedId) ?? null) : null
    if (this.#focusedWayland === next) return
    this.#clearPendingPasteKey()
    this.#worker.postMessage({ type: WorkerInType.CancelSelectionTransfers })
    if (this.#focusedWayland) {
      this.#releaseHeldKeysOn(this.#focusedWayland.connectionGen)
      this.#worker.postMessage({
        type: WorkerInType.KeyboardLeave,
        connectionGen: this.#focusedWayland.connectionGen,
        surfaceId: this.#focusedWayland.surfaceId,
      })
      this.#ime.deactivate()
    }
    this.#focusedWayland = next
    if (!next) return
    this.#worker.postMessage({
      type: WorkerInType.KeyboardEnter,
      connectionGen: next.connectionGen,
      surfaceId: next.surfaceId,
      keys: this.#keyboard.heldKeycodes,
    })
    const tiState = this.#textInputStates.get(next.connectionGen)
    if (tiState && tiState.enabled) {
      this.#ime.updateState(tiState, true)
      this.#syncImeOrigin(next)
      return
    }
    if (next.surfaceHost.ownerDocument.activeElement !== next.surfaceHost) {
      next.surfaceHost.focus({ preventScroll: true })
    }
  }

  restoreWindowDomFocus(windowId: string): void {
    if (this.#disposed) return
    const win = this.#windowById.get(windowId)
    if (!win || this.#focusedWayland !== win) return
    const target =
      this.#ime.enabled && this.#ime.activeConnectionGen === win.connectionGen
        ? this.#ime.element
        : win.surfaceHost
    if (target.ownerDocument.activeElement !== target) {
      target.focus({ preventScroll: true })
    }
  }

  handleWindowCloseRequested(windowId: string): boolean {
    const win = this.#windowById.get(windowId)
    if (!win) return false
    this.closeToplevel(win.connectionGen, win.toplevelId)
    return true
  }

  handleLayoutReported(): void {
    this.#popups.repositionAll()
    if (this.#focusedWayland) this.#syncImeOrigin(this.#focusedWayland)
  }

  handleKeyDown(event: KeyboardEvent): KeyForwardResultValue {
    if (this.#disposed || !this.#focusedWayland) return KeyForwardResult.Ignored
    if (event.isComposing || this.#ime.composing || event.key === 'Process') {
      return KeyForwardResult.Ignored
    }
    const result = this.#keyboard.onKeyDown(event)
    if (!result) {
      if (mapKeyboardCodeToEvdev(event.code) === null) return KeyForwardResult.Ignored
      this.#ime.noteKeyForwarded()
      const keepDefault =
        (event.ctrlKey || event.metaKey) && BROWSER_DEFAULT_CHORD_CODES.has(event.code)
      return keepDefault ? KeyForwardResult.KeepDefault : KeyForwardResult.Consumed
    }
    this.#ime.noteKeyForwarded()
    this.#flushPendingPasteKey()
    const connectionGen = this.#focusedWayland.connectionGen
    const timeMs = Math.round(event.timeStamp)
    const isCtrlOrMeta = event.ctrlKey || event.metaKey
    if (isCtrlOrMeta && !event.altKey && event.code === 'KeyV') {
      this.#pendingPasteKey = {
        connectionGen,
        timeMs,
        evdev: result.evdev,
        depressed: result.masks.depressed,
        latched: result.masks.latched,
        locked: result.masks.locked,
        group: result.masks.group,
        timer: setTimeout(() => this.#flushPendingPasteKey(), 0),
      }
      return KeyForwardResult.KeepDefault
    }
    this.#postKeyPress(connectionGen, timeMs, result.evdev, result.masks)
    return isCtrlOrMeta && BROWSER_DEFAULT_CHORD_CODES.has(event.code)
      ? KeyForwardResult.KeepDefault
      : KeyForwardResult.Consumed
  }

  handleKeyUp(event: KeyboardEvent): boolean {
    if (this.#disposed || !this.#focusedWayland) return false
    const result = this.#keyboard.onKeyUp(event)
    if (!result) return false
    this.#flushPendingPasteKey()
    const connectionGen = this.#focusedWayland.connectionGen
    this.#worker.postMessage({
      type: WorkerInType.KeyboardKey,
      connectionGen,
      timeMs: Math.round(event.timeStamp),
      key: result.evdev,
      state: WlKeyboardKeyState.Released,
    })
    this.#worker.postMessage({
      type: WorkerInType.KeyboardModifiers,
      connectionGen,
      depressed: result.masks.depressed,
      latched: result.masks.latched,
      locked: result.masks.locked,
      group: result.masks.group,
    })
    return true
  }

  importHostClipboardText(text: string | null): void {
    if (this.#disposed) return
    this.#worker.postMessage({ type: WorkerInType.SetHostSelection, text })
  }

  readActiveSelectionText(
    mimeType: string = DEFAULT_CLIPBOARD_MIME,
  ): Promise<{ readonly ok: boolean; readonly text?: string; readonly error?: string }> {
    if (this.#disposed) {
      return Promise.resolve({ ok: false, error: 'Compositor disposed' })
    }
    const requestId = this.#nextSelectionReqId++
    return new Promise((resolve) => {
      this.#selectionWaiters.set(requestId, resolve)
      this.#worker.postMessage({ type: WorkerInType.ReadSelection, requestId, mimeType })
    })
  }

  async exportSelectionToHostClipboard(
    writeClipboard?: (text: string) => Promise<void>,
  ): Promise<ClipboardExportResult> {
    const read = await this.readActiveSelectionText(DEFAULT_CLIPBOARD_MIME)
    if (!read.ok || read.text === undefined) {
      return { ok: false, error: read.error ?? 'No active selection' }
    }
    const writer =
      writeClipboard ??
      (async (text: string) => {
        if (!navigator.clipboard?.writeText) {
          throw new DOMException('Clipboard API unavailable', 'NotAllowedError')
        }
        await navigator.clipboard.writeText(text)
      })
    try {
      await writer(read.text)
      this.#pendingClipboardText = null
      this.#onClipboardPending?.(false)
      this.#onClipboardStatus?.('Copied Wayland selection to clipboard.')
      return { ok: true, text: read.text }
    } catch (error) {
      const denied = isGestureDenial(error)
      const detail = error instanceof Error ? error.message : String(error)
      if (denied) {
        this.#pendingClipboardText = read.text
        this.#onClipboardPending?.(true)
        this.#onClipboardStatus?.('Clipboard write denied without a user gesture.')
      }
      return { ok: false, denied, text: read.text, error: detail }
    }
  }

  async confirmPendingClipboardExport(
    writeClipboard?: (text: string) => Promise<void>,
  ): Promise<ClipboardExportResult> {
    const text = this.#pendingClipboardText
    if (text === null) return { ok: false, error: 'No pending clipboard export' }
    const writer =
      writeClipboard ??
      (async (value: string) => {
        if (!navigator.clipboard?.writeText) {
          throw new DOMException('Clipboard API unavailable', 'NotAllowedError')
        }
        await navigator.clipboard.writeText(value)
      })
    try {
      await writer(text)
      this.#pendingClipboardText = null
      this.#onClipboardPending?.(false)
      this.#onClipboardStatus?.('Copied Wayland selection to clipboard.')
      return { ok: true, text }
    } catch (error) {
      const denied = isGestureDenial(error)
      const detail = error instanceof Error ? error.message : String(error)
      return { ok: false, denied, text, error: detail }
    }
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#pointerLock.dispose()
    this.#abort.abort()
    this.#gpu.dispose()
    if (this.#rafId !== null) {
      cancelAnimationFrame(this.#rafId)
      this.#rafId = null
    }
    this.#frameNeeded = false
    for (const waiter of this.#selectionWaiters.values()) {
      waiter({ ok: false, error: 'Compositor disposed' })
    }
    this.#selectionWaiters.clear()
    try {
      this.#worker.postMessage({ type: WorkerInType.Dispose })
    } catch {
      // Worker may already be terminated.
    }
    this.#worker.onmessage = null
    this.#worker.onerror = null
    this.#worker.terminate()
    for (const surface of this.#surfaces.values()) {
      surface.disposed = true
      surface.displaySurface.unmap()
      surface.displaySurface.dispose()
    }
    this.#surfaces.clear()
    this.#inputs.clear()
    const removals: WmCommand[] = []
    for (const win of this.#windows.values()) {
      if (win.mapped) removals.push({ kind: WmCommandKind.RemoveWindow, id: win.windowId })
    }
    for (const layer of this.#openPopupChains()) {
      removals.push({ kind: WmCommandKind.DismissLayer, id: layer, reason: DismissReason.Owner })
    }
    this.#wm.run(removals)
    for (const win of this.#windows.values()) {
      this.#wm.unregisterMount(win.windowId)
      win.surfaceHost.remove()
    }
    this.#windows.clear()
    this.#windowById.clear()
    this.#windowBySurface.clear()
    this.#textInputStates.clear()
    this.#focusedWayland = null
    this.#clearPendingPasteKey()
    this.#pendingClipboardText = null
    this.#onClipboardPending?.(false)
    this.#cursors.dispose()
    this.#ime.dispose()
    for (const registration of this.#popupLayerElements.values()) registration.abort()
    this.#popupLayerElements.clear()
    this.#popups.dispose()
  }

  #bindGlobalListeners(doc: Document): void {
    const signal = this.#abort.signal
    doc.addEventListener(
      'paste',
      (event) => {
        if (!this.#focusedWayland) return
        const text = event.clipboardData?.getData('text/plain')
        if (typeof text === 'string') {
          this.importHostClipboardText(text)
        }
        this.#flushPendingPasteKey()
      },
      { signal },
    )
    doc.addEventListener(
      'copy',
      () => {
        if (!this.#focusedWayland) return
        void this.exportSelectionToHostClipboard()
      },
      { signal },
    )
  }

  #postKeyPress(
    connectionGen: number,
    timeMs: number,
    evdev: number,
    masks: { depressed: number; latched: number; locked: number; group: number },
  ): void {
    this.#worker.postMessage({
      type: WorkerInType.KeyboardModifiers,
      connectionGen,
      depressed: masks.depressed,
      latched: masks.latched,
      locked: masks.locked,
      group: masks.group,
    })
    this.#worker.postMessage({
      type: WorkerInType.KeyboardKey,
      connectionGen,
      timeMs,
      key: evdev,
      state: WlKeyboardKeyState.Pressed,
    })
  }

  #flushPendingPasteKey(): void {
    const pending = this.#pendingPasteKey
    if (!pending) return
    clearTimeout(pending.timer)
    this.#pendingPasteKey = null
    if (this.#disposed || this.#focusedWayland?.connectionGen !== pending.connectionGen) return
    this.#postKeyPress(pending.connectionGen, pending.timeMs, pending.evdev, pending)
  }

  #clearPendingPasteKey(): void {
    if (!this.#pendingPasteKey) return
    clearTimeout(this.#pendingPasteKey.timer)
    this.#pendingPasteKey = null
  }

  #releaseHeldKeysOn(connectionGen: number): void {
    const released = this.#keyboard.releaseAll()
    for (const key of released.releasedKeycodes) {
      this.#worker.postMessage({
        type: WorkerInType.KeyboardKey,
        connectionGen,
        timeMs: Math.round(performance.now()),
        key,
        state: WlKeyboardKeyState.Released,
      })
    }
    if (released.releasedKeycodes.length > 0) {
      this.#worker.postMessage({
        type: WorkerInType.KeyboardModifiers,
        connectionGen,
        depressed: 0,
        latched: 0,
        locked: 0,
        group: 0,
      })
    }
  }

  #handleWorkerMessage(msg: WorkerOutMessage): void {
    if (this.#disposed) return
    switch (msg.type) {
      case WorkerOutType.GpuBind:
        this.#trees.announce(surfaceKey(msg.connectionGen, msg.surfaceId, msg.surfaceIncarnation))
        this.#gpu.bind(msg)
        return
      case WorkerOutType.GpuAbandon:
        void this.#gpu.abandon(msg, msg.ticket)
        return
      case WorkerOutType.GpuUnbind:
        this.#gpu.unbind(msg)
        return
      case WorkerOutType.Ready:
        return
      case WorkerOutType.ToplevelRegistered:
        this.#registerToplevel(msg.registration)
        return
      case WorkerOutType.ToplevelUpdated:
        this.#updateToplevel(msg.snapshot)
        return
      case WorkerOutType.ToplevelStateRequested:
        this.#requestToplevelState(msg.connectionGen, msg.toplevelId, msg.state, msg.value)
        return
      case WorkerOutType.ToplevelUnmapped:
        this.#unmapToplevel(msg.connectionGen, msg.toplevelId)
        return
      case WorkerOutType.ToplevelMoveRequested:
        this.#adopt(msg.connectionGen, msg.toplevelId, null)
        return
      case WorkerOutType.ToplevelResizeRequested:
        this.#adopt(msg.connectionGen, msg.toplevelId, msg.edges as ResizeEdgeValue)
        return
      case WorkerOutType.PopupRegistered: {
        const popup = this.#popups.register(msg.snapshot)
        const activeCursor = this.#cursors.getApplied(msg.snapshot.connectionGen)
        if (activeCursor) popup.root.style.cursor = activeCursor.css
        this.#openRoot(popup)
        this.#trackPopupLayer(popup)
        return
      }
      case WorkerOutType.PopupUnmapped: {
        const popup = this.#popups.unmap(msg.connectionGen, msg.popupId)
        if (!popup) return
        this.#untrackPopupLayer(popup)
        this.#closeRoot(popup)
        return
      }
      case WorkerOutType.SurfaceCommit:
        this.#inTurn([msg.payload], () => this.#applySurfaceCommit(msg.payload))
        return
      case WorkerOutType.SurfaceTreeCommit:
        this.#inTurn(msg.updates, () => this.#applyTreeCommit(msg.group, msg.revision, msg.updates))
        return
      case WorkerOutType.SubsurfaceRemoved:
        this.#trees.unlink(msg.connectionGen, msg.subsurface)
        return
      case WorkerOutType.SurfaceRetired: {
        const key = surfaceKey(msg.connectionGen, msg.surfaceId, msg.surfaceIncarnation)
        this.#turns.runLast(msg.connectionGen, key, async () => this.#disposeSurface(key))
        return
      }
      case WorkerOutType.CursorUpdated:
        this.#applyCursor(msg.cursor)
        return
      case WorkerOutType.PointerLockRequest: {
        const key = surfaceKey(msg.connectionGen, msg.surfaceId, msg.surfaceIncarnation)
        this.#pointerLock.request(msg, this.#surfaces.get(key)?.canvas)
        return
      }
      case WorkerOutType.PointerLockCancel:
        this.#pointerLock.cancel(msg.connectionGen, msg.token)
        return
      case WorkerOutType.TextInputState:
        this.#handleTextInputState(msg.event)
        return
      case WorkerOutType.SelectionChanged:
        return
      case WorkerOutType.SelectionReadResult: {
        const waiter = this.#selectionWaiters.get(msg.requestId)
        if (waiter) {
          this.#selectionWaiters.delete(msg.requestId)
          waiter({ ok: msg.ok, text: msg.text, error: msg.error })
        }
        return
      }
      case WorkerOutType.ClientDisconnected:
        this.#cleanupClient(msg.connectionGen)
        return
      case WorkerOutType.Error:
        this.#onError?.(msg.message)
        return
    }
  }

  #applyCursor(payload: CursorImagePayload): void {
    void this.#cursors.apply(payload, (connectionGen, applied) => {
      for (const win of this.#windows.values()) {
        if (win.connectionGen === connectionGen) {
          win.surfaceHost.style.cursor = applied.css
        }
      }
      this.#popups.applyCursor(connectionGen, applied.css)
    })
  }

  #handleTextInputState(event: TextInputStateEvent): void {
    this.#textInputStates.set(event.connectionGen, event)
    const isFocused = this.#focusedWayland?.connectionGen === event.connectionGen
    this.#ime.updateState(event, isFocused)
    if (isFocused && this.#focusedWayland) {
      this.#syncImeOrigin(this.#focusedWayland)
    }
  }

  #syncImeOrigin(win: MountedWindow): void {
    const rect = win.surfaceHost.getBoundingClientRect()
    this.#ime.updateSurfaceOrigin(win.connectionGen, win.surfaceId, rect.left, rect.top)
  }

  #resolveSurfaceOrigin(connectionGen: number, surfaceId: number | null): { x: number; y: number } {
    if (surfaceId !== null) {
      for (const surf of this.#surfaces.values()) {
        if (surf.connectionGen === connectionGen && surf.surfaceId === surfaceId) {
          const rect = surf.canvas.getBoundingClientRect()
          return { x: rect.left, y: rect.top }
        }
      }
      for (const win of this.#windows.values()) {
        if (win.connectionGen === connectionGen && win.surfaceId === surfaceId) {
          const rect = win.surfaceHost.getBoundingClientRect()
          return { x: rect.left, y: rect.top }
        }
      }
    }
    return { x: 0, y: 0 }
  }

  #registerToplevel(snapshot: ToplevelRegistration): void {
    const key = toplevelKey(snapshot.connectionGen, snapshot.toplevelId)
    if (this.#windows.has(key)) return
    const windowId = windowIdFor(snapshot.connectionGen, snapshot.toplevelId)
    const surfaceHost = document.createElement('div')
    surfaceHost.className = 'wayland-surface-host'
    surfaceHost.tabIndex = -1
    surfaceHost.dataset.connection = String(snapshot.connectionGen)
    surfaceHost.dataset.toplevel = String(snapshot.toplevelId)
    surfaceHost.dataset.surface = String(snapshot.surfaceId)

    const win: MountedWindow = {
      key,
      windowId,
      connectionGen: snapshot.connectionGen,
      toplevelId: snapshot.toplevelId,
      surfaceId: snapshot.surfaceId,
      surfaceIncarnation: snapshot.surfaceIncarnation,
      surfaceHost,
      snapshot,
      logicalWidth: 0,
      logicalHeight: 0,
      answers: NO_CONFIGURE,
      mapped: false,
      requested: snapshot.requested,
      stateReply: snapshot.stateReply,
      restoreKey: null,
    }
    this.#windows.set(key, win)
    this.#windowById.set(windowId, win)
    this.#windowBySurface.set(
      surfaceKey(snapshot.connectionGen, snapshot.surfaceId, snapshot.surfaceIncarnation),
      win,
    )
    this.#openRoot(win)
  }

  /** Makes a window or popup the root of its surface's tree, and takes its input. */
  #openRoot(root: SurfaceRoot): void {
    const { connectionGen, surfaceHost } = root
    const key = surfaceKey(connectionGen, root.surfaceId, root.surfaceIncarnation)
    if (this.#inputs.has(key)) return
    this.#trees.openRoot(key, surfaceHost)
    const input = new SurfaceInput(
      surfaceHost,
      {
        connectionGen,
        hitTest: (x, y) => this.#hitTest(key, x, y),
        toSurface: (surface, x, y) => this.#trees.toSurface(key, surface, x, y),
        isLocked: (hit) => {
          const canvas = this.#surfaces.get(hit)?.canvas
          return canvas !== undefined && this.#pointerLock.isLockedTo(canvas)
        },
      },
      (message) => this.#worker.postMessage(message),
    )
    this.#inputs.set(key, input)
  }

  #hitTest(rootKey: string, x: number, y: number): InputHit | null {
    const hit = this.#trees.hitTest(rootKey, x, y)
    const mounted = hit && this.#surfaces.get(hit.key)
    return mounted ? { ...hit, surfaceId: mounted.surfaceId } : null
  }

  /**
   * Takes a closed window or popup off the page. Its canvases stay until the worker retires their
   * surfaces: the client may show the subsurfaces again in its next window.
   */
  #closeRoot(root: SurfaceRoot): void {
    const key = surfaceKey(root.connectionGen, root.surfaceId, root.surfaceIncarnation)
    this.#gpu.removeSurface(key)
    this.#inputs.get(key)?.leave()
    this.#inputs.delete(key)
    this.#trees.closeRoot(key)
  }

  /** Metadata only: window state never rides on `ToplevelUpdated`, so `set_title` cannot undo a maximize. */
  #updateToplevel(snapshot: ToplevelStateSnapshot): void {
    const win = this.#windows.get(toplevelKey(snapshot.connectionGen, snapshot.toplevelId))
    if (!win) return
    const previous = win.snapshot
    win.snapshot = snapshot
    if (!win.mapped || sameToplevelMetadata(previous, snapshot)) return
    this.#wm.run([
      {
        kind: WmCommandKind.UpdateWindow,
        id: win.windowId,
        title: toplevelTitle(snapshot),
        appId: snapshot.appId,
        parentId: parentWindowId(snapshot),
        constraints: toplevelConstraints(snapshot),
      },
    ])
  }

  /** Edge-triggered: every request reaches the engine, which always answers with a configure. */
  #requestToplevelState(
    connectionGen: number,
    toplevelId: number,
    state: WindowStateKeyValue,
    value: boolean,
  ): void {
    const win = this.#windows.get(toplevelKey(connectionGen, toplevelId))
    if (!win) return
    if (win.mapped) {
      this.#wm.run([{ kind: WmCommandKind.StateRequest, id: win.windowId, state, value }])
      return
    }
    win.requested = { ...win.requested, [state]: value }
    // Like the worker's hold before registration: minimize gets no configure reply.
    if (state !== WindowStateKey.Minimized) win.stateReply = true
  }

  #adopt(connectionGen: number, toplevelId: number, edge: ResizeEdgeValue | null): void {
    const win = this.#windows.get(toplevelKey(connectionGen, toplevelId))
    if (win?.mapped) this.#wm.adopt(win.windowId, edge)
  }

  #mapWindowInTree(win: MountedWindow): void {
    if (win.mapped) return
    win.mapped = true
    const snap = win.snapshot
    const cursor = this.#cursors.getApplied(win.connectionGen)
    if (cursor) win.surfaceHost.style.cursor = cursor.css
    win.restoreKey = waylandRestoreKey(snap.appId, this.#mappedRestoreKeys())
    this.#wm.registerMount(win.windowId, win.surfaceHost)
    this.#wm.run([
      {
        kind: WmCommandKind.AddWindow,
        id: win.windowId,
        windowKind: WindowKind.Wayland,
        restoreKey: win.restoreKey,
        parentId: parentWindowId(snap),
        title: toplevelTitle(snap),
        appId: snap.appId,
        constraints: toplevelConstraints(snap),
        committed: { width: win.logicalWidth, height: win.logicalHeight },
        requested: win.requested,
        stateReply: win.stateReply,
        focus: true,
      },
    ])
    win.requested = DEFAULT_WINDOW_STATE
    win.stateReply = false
  }

  #mappedRestoreKeys(): Set<string> {
    const keys = new Set<string>()
    for (const win of this.#windows.values()) {
      if (win.mapped && win.restoreKey !== null) keys.add(win.restoreKey)
    }
    return keys
  }

  #unmapWindow(win: MountedWindow): void {
    if (!win.mapped) return
    win.mapped = false
    win.restoreKey = null
    this.#wm.run([{ kind: WmCommandKind.RemoveWindow, id: win.windowId }])
    this.#wm.unregisterMount(win.windowId)
  }

  /** Every popup root joins its connection's chain layer; a grabbed one opens the layer. */
  #trackPopupLayer(popup: MountedPopup): void {
    const layer = popupChainLayer(popup.connectionGen)
    if (!this.#popupLayerElements.has(popup.key)) {
      const registration = new AbortController()
      this.#popupLayerElements.set(popup.key, registration)
      this.#wm.registerLayerElement(layer.id, popup.root, registration.signal)
    }
    if (popup.grabbed) this.#wm.run([{ kind: WmCommandKind.OpenLayer, layer }])
  }

  /** Closes the chain layer once its connection has no grabbed popup left. */
  #untrackPopupLayer(popup: MountedPopup): void {
    this.#popupLayerElements.get(popup.key)?.abort()
    this.#popupLayerElements.delete(popup.key)
    if (this.#popups.hasGrabbed(popup.connectionGen)) return
    const id = popupChainLayer(popup.connectionGen).id
    this.#wm.run([{ kind: WmCommandKind.DismissLayer, id, reason: DismissReason.Owner }])
  }

  #openPopupChains(): string[] {
    const ids = new Set<string>()
    for (const popup of this.#popups.all()) {
      if (popup.grabbed) ids.add(popupChainLayer(popup.connectionGen).id)
    }
    return Array.from(ids)
  }

  #unmapToplevel(connectionGen: number, toplevelId: number): void {
    const key = toplevelKey(connectionGen, toplevelId)
    const win = this.#windows.get(key)
    if (!win) return
    const surfKey = surfaceKey(win.connectionGen, win.surfaceId, win.surfaceIncarnation)
    this.#closeRoot(win)
    this.#windows.delete(key)
    this.#windowById.delete(win.windowId)
    this.#windowBySurface.delete(surfKey)
    this.#unmapWindow(win)
    win.surfaceHost.remove()
  }

  #cleanupClient(connectionGen: number): void {
    this.#pointerLock.releaseConnection(connectionGen)
    this.#gpu.disconnect(connectionGen)
    this.#cursors.cleanupConnection(connectionGen)
    this.#textInputStates.delete(connectionGen)
    if (this.#ime.activeConnectionGen === connectionGen) {
      this.#ime.deactivate()
    }
    for (const popup of this.#popups.cleanupConnection(connectionGen)) {
      this.#untrackPopupLayer(popup)
      this.#closeRoot(popup)
    }
    for (const win of Array.from(this.#windows.values())) {
      if (win.connectionGen === connectionGen) {
        this.#unmapToplevel(win.connectionGen, win.toplevelId)
      }
    }
    for (const mounted of Array.from(this.#surfaces.values())) {
      if (mounted.connectionGen === connectionGen) this.#disposeSurface(mounted.key)
    }
    this.#trees.forgetConnection(connectionGen)
  }

  /**
   * Runs the work after everything its surfaces were sent before. A tree waits for all of its
   * surfaces: an unmap that overtook a revision in flight would cancel it and lose the others'
   * frames.
   */
  #inTurn(updates: readonly SurfaceCommitPayload[], work: () => Promise<void>): void {
    const keys = updates.map(payloadKey)
    for (const key of keys) this.#trees.announce(key)
    this.#turns.run(keys, work)
  }

  async #applySurfaceCommit(payload: SurfaceCommitPayload): Promise<void> {
    if (payload.hasFrameCallbacks) this.#scheduleFrameTick()
    const presented = await this.#takeCommit(payload)
    if (!presented) return
    try {
      await presented.surface.displaySurface.presentShm(presented.frame)
    } catch (error) {
      this.#handlePresentError(error, [presented])
      return
    }
    this.#mapRoot(presented.surface.key)
    if (payload.hasFrameCallbacks) this.#scheduleFrameTick()
  }

  /**
   * Applies all of a commit but its pixels, and returns those if there are any to show. The frame
   * of a closed window or popup is dropped, because its canvas is about to go.
   */
  async #takeCommit(payload: SurfaceCommitPayload): Promise<PresentedSurface | null> {
    const key = payloadKey(payload)
    if (this.#disposed || !this.#trees.commit(key, payload)) return null
    if (payload.unmapped) {
      this.#unmapSurface(key)
      return null
    }
    if (payload.gpu) {
      await this.#publishGpu(key, payload)
      return null
    }
    const frame = toShmFrame(payload)
    if (!frame) return null
    const surface = this.#surfaces.get(key) ?? (await this.#mountSurface(payload))
    if (!surface) return null
    this.#syncSurfaceGeometry(surface, payload)
    this.#trees.setDrawn(key, true)
    return { payload, surface, frame }
  }

  async #publishGpu(key: string, payload: SurfaceCommitPayload): Promise<void> {
    const surface = this.#surfaces.get(key)
    if (!surface || !(await this.#gpu.commit(payload)) || this.#disposed) return
    this.#syncSurfaceGeometry(surface, payload)
    this.#trees.setDrawn(key, true)
    this.#mapRoot(key)
  }

  /** Shows the window or popup of this surface, if it has one, now that there is a frame in it. */
  #mapRoot(key: string): void {
    const win = this.#windowBySurface.get(key)
    if (win) this.#mapWindowInTree(win)
    const popup = this.#popups.getBySurfaceKey(key)
    if (popup) this.#popups.markMapped(popup, true)
  }

  /** Answers the tree's frame callbacks after its turn, whatever became of it. */
  async #applyTreeCommit(
    group: number,
    revision: number,
    updates: readonly SurfaceCommitPayload[],
  ): Promise<void> {
    try {
      await this.#presentTree(group, revision, updates)
    } finally {
      if (updates.some((payload) => payload.hasFrameCallbacks)) this.#scheduleFrameTick()
    }
  }

  async #presentTree(
    group: number,
    revision: number,
    updates: readonly SurfaceCommitPayload[],
  ): Promise<void> {
    const display = await this.#ensureDisplay()
    const presented: PresentedSurface[] = []
    for (const payload of updates) {
      const taken = await this.#takeCommit(payload)
      if (taken) presented.push(taken)
    }
    if (presented.length === 0 || this.#disposed) return
    const frames = presented.map(({ surface, frame }) => ({
      surface: surface.displaySurface,
      frame,
    }))
    try {
      await display.stageRevision(group, revision, frames)
    } catch (error) {
      this.#handlePresentError(error, presented)
      return
    }
    const root = updates[0]!
    if (!root.unmapped) this.#mapRoot(payloadKey(root))
  }

  /**
   * A present the compositor cancelled by disposing one of its surfaces is no error. Whatever
   * the reason, the surfaces that stay lost a frame, so their next one uploads in full.
   */
  #handlePresentError(error: unknown, presented: readonly PresentedSurface[]): void {
    const staying = presented.filter(({ surface }) => !surface.disposed)
    const cancelled = staying.length < presented.length
    if (!cancelled && !isFullRefreshError(error)) {
      this.#onError?.(error instanceof Error ? error.message : String(error))
    }
    for (const { payload } of staying) {
      this.#worker.postMessage({
        type: WorkerInType.SurfaceFullRefresh,
        connectionGen: payload.connectionGen,
        surfaceId: payload.surfaceId,
        surfaceIncarnation: payload.surfaceIncarnation,
      })
    }
  }

  #unmapSurface(key: string): void {
    this.#surfaces.get(key)?.displaySurface.unmap()
    this.#trees.setDrawn(key, false)
    const popup = this.#popups.getBySurfaceKey(key)
    if (popup) this.#popups.markMapped(popup, false)
    const win = this.#windowBySurface.get(key)
    if (win) this.#unmapWindow(win)
  }

  async #ensureDisplay(): Promise<DisplayHost> {
    if (this.#display) return this.#display
    this.#displayPromise ??= this.#wayland.openDisplay().then((display) => {
      this.#display = display
      return display
    })
    return this.#displayPromise
  }

  /** The surface's canvas, unless the surface has gone by the time the display is open. */
  async #mountSurface(request: CanvasRequest): Promise<MountedSurface | null> {
    const key = payloadKey(request)
    const existing = this.#surfaces.get(key)
    if (existing) return existing
    const display = await this.#ensureDisplay()
    if (this.#disposed || !this.#trees.has(key)) return null
    const again = this.#surfaces.get(key)
    if (again) return again

    const { connectionGen, surfaceId, surfaceIncarnation } = request
    const logicalWidth = Math.max(1, request.logicalWidth)
    const logicalHeight = Math.max(1, request.logicalHeight)
    const canvas = document.createElement('canvas')
    canvas.dataset.surface = String(surfaceId)
    canvas.style.width = `${logicalWidth}px`
    canvas.style.height = `${logicalHeight}px`
    const mounted: MountedSurface = {
      key,
      connectionGen,
      surfaceId,
      surfaceIncarnation,
      canvas,
      displaySurface: display.createSurface(canvas, { imageId: connectionGen }),
      disposed: false,
      logicalWidth,
      logicalHeight,
    }
    this.#surfaces.set(key, mounted)
    this.#placeCanvas(key, this.#trees.placementOf(key))
    return mounted
  }

  /**
   * Puts a surface's canvas where the tree has it. The root's canvas is in the flow of its
   * element, and the others are placed around it.
   */
  #placeCanvas(key: string, { root, x, y, z, visible }: Placement<HTMLElement>): void {
    const canvas = this.#surfaces.get(key)?.canvas
    if (!canvas) return
    if (!root) {
      canvas.remove()
      return
    }
    const isRoot = z === 0
    canvas.className = isRoot ? 'wayland-canvas' : 'wayland-subsurface-canvas'
    canvas.style.visibility = visible ? '' : 'hidden'
    if (!isRoot) {
      canvas.style.left = `${x}px`
      canvas.style.top = `${y}px`
      canvas.style.zIndex = String(z)
    }
    if (canvas.parentElement !== root) root.append(canvas)
  }

  #syncSurfaceGeometry(mounted: MountedSurface, payload: SurfaceCommitPayload): void {
    const width = Math.max(1, payload.logicalWidth)
    const height = Math.max(1, payload.logicalHeight)
    if (mounted.logicalWidth !== width || mounted.logicalHeight !== height) {
      mounted.logicalWidth = width
      mounted.logicalHeight = height
      mounted.canvas.style.width = `${width}px`
      mounted.canvas.style.height = `${height}px`
    }
    const ownerWindow = this.#windowBySurface.get(mounted.key)
    if (!ownerWindow) return
    // Frames that change nothing stop here: a 60 FPS client must not cost a WM solve each (#22).
    const { answers } = payload
    const sameSize = ownerWindow.logicalWidth === width && ownerWindow.logicalHeight === height
    if (sameSize && ownerWindow.answers === answers) return
    ownerWindow.logicalWidth = width
    ownerWindow.logicalHeight = height
    ownerWindow.answers = answers
    ownerWindow.surfaceHost.style.width = `${width}px`
    ownerWindow.surfaceHost.style.height = `${height}px`
    if (!ownerWindow.mapped) return
    const id = ownerWindow.windowId
    this.#wm.run([{ kind: WmCommandKind.CommitSize, id, width, height, answers }])
  }

  #disposeSurface(key: string): void {
    this.#gpu.removeSurface(key)
    this.#trees.forget(key)
    const mounted = this.#surfaces.get(key)
    if (!mounted) return
    this.#surfaces.delete(key)
    mounted.disposed = true
    mounted.displaySurface.unmap()
    mounted.displaySurface.dispose()
    mounted.canvas.remove()
  }

  #scheduleFrameTick(): void {
    this.#frameNeeded = true
    if (this.#rafId !== null || this.#disposed) return
    this.#rafId = requestAnimationFrame((timestamp) => {
      this.#rafId = null
      if (this.#disposed || !this.#frameNeeded) return
      this.#frameNeeded = false
      this.#worker.postMessage({ type: WorkerInType.FrameTick, timestampMs: Math.round(timestamp) })
    })
  }
}
