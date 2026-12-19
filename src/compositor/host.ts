import { detectPlatform, type Platform } from '@shaulavo/hotkeys'
import type {
  DisplayFormatValue,
  DisplayHost,
  DisplayHostShmFrame,
  WaylandRuntimePort,
} from '../session/wayland'
import {
  DEFAULT_WINDOW_STATE,
  DismissReason,
  KeyForwardResult,
  KeyboardStateTracker,
  LayerKind,
  mapKeyboardCodeToEvdev,
  NO_CONFIGURE,
  sameSize,
  WindowKind,
  WindowStateKey,
  WmCommandKind,
  type ConfigureSerial,
  type KeyForwardResultValue,
  type LayerEntry,
  type ResizeEdgeValue,
  type Size,
  type WindowConfigure,
  type WindowPlace,
  type WindowStateKeyValue,
  type WindowStateSet,
  type WmCommand,
} from '../wm'
import { CursorDomController, type AppliedCursor } from './cursor-dom'
import { GpuHost } from './gpu-host'
import { ImeBridge } from './ime-bridge'
import { InputLine } from './input-line'
import { placeCanvas, placeRoot, type MountedSurface } from './mounted-surface'
import { PointerLockController } from './pointer-lock'
import { PopupLayer, type MountedPopup, type ParentPlace, type Point } from './popup-layer'
import {
  DEFAULT_OUTPUT_CONFIG,
  type OutputConfig,
  type Rect,
  type TextInputStateEvent,
  type ToplevelRegistration,
  type ToplevelStateSnapshot,
} from './ports'
import { WlKeyboardKeyState } from './protocol/enums'
import { SurfaceInput, type InputHit } from './surface-input'
import { CommitFrame, SurfaceTrees, type CommitFrameValue } from './surface-tree'
import { surfaceKey } from './surface-turns'
import {
  WorkerInType,
  WorkerOutType,
  type CursorImagePayload,
  type InputTarget,
  type SurfaceCommitPayload,
  type WorkerInMessage,
  type WorkerOutMessage,
} from './worker-protocol'
import { xkbKeymapBytes } from './xkb-keymap'

const FULL_REFRESH_CODE = 'full-refresh-required'
const TEXT_FIELD_TAG = 'TEXTAREA'
const ESCAPE_KEY = 'Escape'
const HIDDEN: DocumentVisibilityState = 'hidden'
/** Of computed styles. */
const VISIBLE = 'visible'
const DEFAULT_CLIPBOARD_MIME = 'text/plain;charset=utf-8'
const PASTE_LETTER = 'v'
const BROWSER_SHORTCUT_LETTERS = new Set(['c', PASTE_LETTER, 'x', 't', 'w', 'r', 'l', 'n'])

interface PendingPasteKey {
  readonly window: MountedWindow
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

const CORNER = { x: 0, y: 0 } as const

/** The window manager as the compositor sees it. */
export interface CompositorWmPort {
  run(commands: readonly WmCommand[]): void
  registerMount(id: string, element: HTMLElement): void
  unregisterMount(id: string, element: HTMLElement): void
  registerLayerElement(layerId: string, element: HTMLElement, signal: AbortSignal): void
  /** Starts a client-requested move (`edge === null`) or resize on a still-pressed pointer. */
  adopt(windowId: string, edge: ResizeEdgeValue | null): boolean
  /** Where the corner of a window's element is on the page, or `null` while the window is not open. */
  placeOf(windowId: string): WindowPlace | null
}

export interface CompositorHostOptions {
  readonly container: HTMLElement
  readonly overlayRoot?: HTMLElement
  readonly wm: CompositorWmPort
  readonly wayland: WaylandRuntimePort
  readonly output?: Partial<OutputConfig>
  readonly webGpuCapable?: boolean
  /** The user's system, which says what the Alt key does. */
  readonly platform?: Platform
  readonly createWorker?: () => WorkerPort
  readonly onClipboardStatus?: (message: string) => void
  readonly onClipboardPending?: (hasPending: boolean) => void
  readonly onError?: (message: string) => void
  /** The app that `awaitsTextField` was true for has said whether it has one. */
  readonly onTextFieldKnown?: () => void
}

/** What tells one surface from all others. */
type SurfaceName = InputTarget

/** One surface's part in a present. */
interface PresentedSurface {
  readonly payload: SurfaceCommitPayload
  readonly surface: MountedSurface
  readonly frame: DisplayHostShmFrame
}

type TreeCommit = Extract<
  WorkerOutMessage,
  { readonly type: typeof WorkerOutType.SurfaceTreeCommit }
>

interface ArrivedCommit {
  readonly key: string
  readonly payload: SurfaceCommitPayload
  readonly frame: CommitFrameValue
}

interface MountedWindow {
  readonly key: string
  readonly windowId: string
  readonly connectionGen: number
  readonly toplevelId: number
  readonly toplevelIncarnation: number
  readonly surfaceId: number
  readonly surfaceIncarnation: number
  readonly surfaceHost: HTMLElement
  snapshot: ToplevelStateSnapshot
  /** The size the window manager last heard, and which of its configures that answers. */
  committed: Size
  answers: ConfigureSerial
  mapped: boolean
  /** State requests accumulated until the window maps. */
  requested: WindowStateSet
  stateReply: boolean
  restoreKey: string | null
}

function isVisible(element: HTMLElement): boolean {
  return element.ownerDocument.defaultView?.getComputedStyle(element).visibility === VISIBLE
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

/** Only the identity crosses to the worker, even when it comes from a mounted window. */
function inputTarget({ connectionGen, surfaceId, surfaceIncarnation }: SurfaceName): InputTarget {
  return { connectionGen, surfaceId, surfaceIncarnation }
}

function keyOf(name: SurfaceName): string {
  return surfaceKey(name.connectionGen, name.surfaceId, name.surfaceIncarnation)
}

function toplevelKey(connectionGen: number, toplevelId: number): string {
  return `${connectionGen}:${toplevelId}`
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

/** One layer per connection's grabbed popup chain. */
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
  /** Takes frames and window sizes at once, and the rest through `#userInput`. */
  readonly #worker: WorkerPort
  readonly #userInput: InputLine
  readonly #wm: CompositorWmPort
  readonly #onClipboardStatus?: (message: string) => void
  readonly #onClipboardPending?: (hasPending: boolean) => void
  readonly #onError?: (message: string) => void
  readonly #onTextFieldKnown?: () => void
  readonly #windows = new Map<string, MountedWindow>()
  readonly #windowById = new Map<string, MountedWindow>()
  /**
   * Windows opened so far, which numbers them. A client may open one with the ids of another that
   * closed, before the window manager has drawn that it did.
   */
  #opened = 0
  readonly #windowBySurface = new Map<string, MountedWindow>()
  /** A canvas belongs to its surface: it outlives the window that shows it. */
  readonly #surfaces = new Map<string, MountedSurface>()
  /** Where each surface is. Windows and popups are roots, opened with the element for canvases. */
  readonly #trees = new SurfaceTrees<HTMLElement>((key, placement, previousRoot) => {
    if (previousRoot && previousRoot !== placement.root) this.#inputs.get(previousRoot)?.detach(key)
    const mounted = this.#surfaces.get(key)
    if (mounted) placeCanvas(mounted.canvas, placement)
  })
  /** The input of each open window and popup, by the element holding its canvases. */
  readonly #inputs = new Map<HTMLElement, SurfaceInput>()
  readonly #selectionWaiters = new Map<
    number,
    (res: { readonly ok: boolean; readonly text?: string; readonly error?: string }) => void
  >()
  readonly #textInputStates = new Map<number, TextInputStateEvent>()
  readonly #keyboard: KeyboardStateTracker
  /** The version of the layout that apps have, or get once its file is made. */
  #sentLayout: number | null = null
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
  /** The window that is dragged. Its popups don't follow it, so they hide meanwhile. */
  #heldWindowId: string | null = null
  /** The focused window, until its app says whether one of its text fields takes typing. */
  #undecided: MountedWindow | null = null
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
    this.#onTextFieldKnown = options.onTextFieldKnown

    const overlayRoot = options.overlayRoot ?? options.container.ownerDocument.body
    this.#ime = new ImeBridge(overlayRoot, {
      onCommit: (connectionGen, commit) => {
        const win = this.#focusedWayland
        if (this.#disposed || win?.connectionGen !== connectionGen) return
        this.#userInput.post({ type: WorkerInType.TextInputCommit, ...inputTarget(win), commit })
      },
    })

    this.#pointerLock = new PointerLockController(
      options.container.ownerDocument,
      (target, outcome) => {
        if (this.#disposed) return
        this.#userInput.post({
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
    this.#userInput = new InputLine((message) => this.#worker.postMessage(message))
    this.#gpu = new GpuHost(
      (message) => this.#worker.postMessage(message),
      async (target) => {
        const mounted = await this.#mountSurface(target)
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
    this.#popups = new PopupLayer(overlayRoot, output, {
      windowPlace: (windowKey) => this.#windowPlace(windowKey),
      tell: (placement) => this.#worker.postMessage({ type: WorkerInType.PopupPlaced, placement }),
    })
    this.#worker.postMessage(
      {
        type: WorkerInType.Init,
        webGpuCapable:
          options.webGpuCapable ?? (typeof navigator !== 'undefined' && 'gpu' in navigator),
        listenerPort: options.wayland.listenerPort,
        readRectsPort: options.wayland.readRectsPort,
        output,
      },
      [options.wayland.listenerPort, options.wayland.readRectsPort],
    )
    this.#keyboard = new KeyboardStateTracker({
      isMac: (options.platform ?? detectPlatform()) === 'mac',
      takesText: () => this.imeActive,
    })
    this.#sendKeymap()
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

  /** A text field of the focused app takes typing, and the page's focus is where that goes. */
  get imeActive(): boolean {
    return this.#ime.enabled && this.#ime.focused
  }

  /** WM selection survives a visit to a host control. Fresh input follows actual DOM focus. */
  acceptsInput(target: EventTarget | null): boolean {
    const win = this.#focusedWayland
    if (this.#disposed || !win || target !== win.surfaceHost.ownerDocument.activeElement)
      return false
    return target === win.surfaceHost || target === this.#ime.element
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
    this.#popups.setArea(output)
  }

  handleWindowConfigure({ id, size, states, force, serial }: WindowConfigure): void {
    if (this.#disposed) return
    const win = this.#windowById.get(id)
    if (!win) return
    this.#worker.postMessage({
      type: WorkerInType.ConfigureToplevel,
      connectionGen: win.connectionGen,
      toplevelId: win.toplevelId,
      toplevelIncarnation: win.toplevelIncarnation,
      configure: { width: size.width, height: size.height, states, force, wmSerial: serial },
    })
  }

  /** The user drags window `id`, or let it go (`null`). */
  handleWindowHeld(id: string | null): void {
    this.#heldWindowId = id
    this.#popups.repositionAll()
  }

  /** A grabbed popup chain was dismissed by Escape or an outside press. */
  handleLayerDismissed(layer: LayerEntry): void {
    if (this.#disposed || layer.kind !== LayerKind.PopupChain) return
    if (layer.connectionGen === null) return
    const first = this.#popups.firstGrabbed(layer.connectionGen)
    if (first) this.#userInput.post({ type: WorkerInType.DismissPopups, ...inputTarget(first) })
  }

  /** The page lost focus: release the focused client's held keys and pending transfers. */
  handleBlur(): void {
    if (this.#disposed) return
    this.#clearPendingPasteKey()
    if (this.#focusedWayland) this.#releaseHeldKeysOn(this.#focusedWayland)
    this.#userInput.post({ type: WorkerInType.CancelSelectionTransfers })
  }

  handleWindowFocusChanged(focusedId: string | null): void {
    if (this.#disposed) return
    const next = focusedId ? (this.#windowById.get(focusedId) ?? null) : null
    if (this.#focusedWayland === next) return
    this.#clearPendingPasteKey()
    this.#userInput.post({ type: WorkerInType.CancelSelectionTransfers })
    if (this.#focusedWayland) {
      this.#releaseHeldKeysOn(this.#focusedWayland)
      this.#userInput.post({
        type: WorkerInType.KeyboardLeave,
        connectionGen: this.#focusedWayland.connectionGen,
        surfaceId: this.#focusedWayland.surfaceId,
      })
      this.#ime.deactivate()
    }
    const keepsTextField = next !== null && this.#keepsTextField(next)
    this.#undecided = keepsTextField ? next : null
    this.#focusedWayland = next
    if (!next) return
    this.#userInput.post({
      type: WorkerInType.KeyboardEnter,
      ...inputTarget(next),
      keys: this.#keyboard.heldKeycodes,
    })
    if (keepsTextField) {
      this.#ime.focus()
      return
    }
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

  /**
   * Whether the app in this window, which has the focus or is about to get it, has yet to say if
   * one of its text fields takes typing. Until then the page's focus stays in a text field, so an
   * on-screen keyboard neither closes nor opens again and nothing is laid out for it twice.
   */
  awaitsTextField(windowId: string): boolean {
    const win = this.#windowById.get(windowId)
    if (!win) return false
    return win === this.#focusedWayland ? win === this.#undecided : this.#keepsTextField(win)
  }

  /** Focus moves from a text field to an app that is not known to have one. */
  #keepsTextField(win: MountedWindow): boolean {
    if (this.#textInputStates.get(win.connectionGen)?.enabled) return false
    return win.surfaceHost.ownerDocument.activeElement?.tagName === TEXT_FIELD_TAG
  }

  /** The app has handled the focus: without a text field, the page's focus goes to its surface. */
  #settleTextField(win: MountedWindow, enabled: boolean): void {
    if (this.#undecided !== win) return
    this.#undecided = null
    if (!enabled && this.#ime.focused) win.surfaceHost.focus({ preventScroll: true })
    this.#onTextFieldKnown?.()
  }

  restoreWindowDomFocus(windowId: string): void {
    if (this.#disposed) return
    const win = this.#windowById.get(windowId)
    if (!win || this.#focusedWayland !== win) return
    const takesText = this.#ime.enabled && this.#ime.activeConnectionGen === win.connectionGen
    const target = takesText || this.#undecided === win ? this.#ime.element : win.surfaceHost
    if (target.ownerDocument.activeElement !== target) {
      target.focus({ preventScroll: true })
    }
  }

  handleWindowCloseRequested(windowId: string): boolean {
    const win = this.#windowById.get(windowId)
    if (!win) return false
    if (this.#disposed) return true
    this.#userInput.post({
      type: WorkerInType.CloseToplevel,
      connectionGen: win.connectionGen,
      toplevelId: win.toplevelId,
      toplevelIncarnation: win.toplevelIncarnation,
    })
    return true
  }

  handleLayoutReported(): void {
    this.#popups.repositionAll()
    if (this.#focusedWayland) this.#syncImeOrigin(this.#focusedWayland)
  }

  handleKeyDown(event: KeyboardEvent): KeyForwardResultValue {
    if (this.#disposed || !this.#focusedWayland) return KeyForwardResult.Ignored
    if (event.isComposing || event.key === 'Process' || this.#ime.takesKey(event)) {
      return KeyForwardResult.Ignored
    }
    if (event.key === ESCAPE_KEY) this.#endPointerLock(this.#focusedWayland.connectionGen)
    const result = this.#keyboard.onKeyDown(event)
    if (!result) {
      if (mapKeyboardCodeToEvdev(event.code) === null) return KeyForwardResult.Ignored
      this.#ime.noteKeyForwarded()
      return this.#isBrowserShortcut(event)
        ? KeyForwardResult.KeepDefault
        : KeyForwardResult.Consumed
    }
    this.#ime.noteKeyForwarded()
    this.#flushPendingPasteKey()
    if (this.#keyboard.layout.version !== this.#sentLayout) this.#sendKeymap()
    const timeMs = Math.round(event.timeStamp)
    if (this.#isPaste(event)) {
      this.#pendingPasteKey = {
        window: this.#focusedWayland,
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
    this.#postKeyPress(this.#focusedWayland, timeMs, result.evdev, result.masks)
    return this.#isBrowserShortcut(event) ? KeyForwardResult.KeepDefault : KeyForwardResult.Consumed
  }

  /** Control or Meta with a letter that the browser acts on itself. */
  #isBrowserShortcut(event: KeyboardEvent): boolean {
    if (!event.ctrlKey && !event.metaKey) return false
    const letter = this.#keyboard.shortcutCharacter(event)
    return letter !== null && BROWSER_SHORTCUT_LETTERS.has(letter)
  }

  #isPaste(event: KeyboardEvent): boolean {
    if (event.altKey || !this.#isBrowserShortcut(event)) return false
    return this.#keyboard.shortcutCharacter(event) === PASTE_LETTER
  }

  /** Tells apps what the keyboard types, ahead of everything that is posted after this. */
  #sendKeymap(): void {
    const { layout } = this.#keyboard
    const { version } = layout
    this.#sentLayout = version
    const bytes = xkbKeymapBytes(layout)
    const { byteLength: size } = bytes
    const making = this.#wayland.createKeymap(bytes).then(
      (handle) => ({ type: WorkerInType.Keymap, handle, size }),
      (error: unknown) => {
        // The next press tries again, unless a later keymap is already on its way.
        if (this.#sentLayout === version) this.#sentLayout = null
        if (!this.#disposed) this.#onError?.(`Apps got no keyboard layout: ${String(error)}`)
        return null
      },
    )
    this.#userInput.postWhenMade(making)
  }

  handleKeyUp(event: KeyboardEvent): boolean {
    if (this.#disposed || !this.#focusedWayland) return false
    const result = this.#keyboard.onKeyUp(event)
    if (!result) return false
    this.#flushPendingPasteKey()
    const target = inputTarget(this.#focusedWayland)
    this.#userInput.post({
      type: WorkerInType.KeyboardKey,
      ...target,
      timeMs: Math.round(event.timeStamp),
      key: result.evdev,
      state: WlKeyboardKeyState.Released,
    })
    this.#userInput.post({
      type: WorkerInType.KeyboardModifiers,
      ...target,
      depressed: result.masks.depressed,
      latched: result.masks.latched,
      locked: result.masks.locked,
      group: result.masks.group,
    })
    return true
  }

  importHostClipboardText(text: string | null): void {
    if (this.#disposed) return
    this.#userInput.post({ type: WorkerInType.SetHostSelection, text })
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
      this.#userInput.post({ type: WorkerInType.ReadSelection, requestId, mimeType })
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
      this.#wm.unregisterMount(win.windowId, win.surfaceHost)
      win.surfaceHost.remove()
    }
    this.#windows.clear()
    this.#windowById.clear()
    this.#windowBySurface.clear()
    this.#textInputStates.clear()
    this.#focusedWayland = null
    this.#undecided = null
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
    doc.addEventListener('visibilitychange', () => this.#reportVisibility(doc), { signal })
    this.#reportVisibility(doc)
    doc.addEventListener(
      'paste',
      (event) => {
        if (!this.acceptsInput(event.target)) return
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
      (event) => {
        if (!this.acceptsInput(event.target)) return
        void this.exportSelectionToHostClipboard()
      },
      { signal },
    )
  }

  /** Follow the click that may start a lock in the worker, even if its request has yet to arrive. */
  #endPointerLock(connectionGen: number): void {
    this.#userInput.post({ type: WorkerInType.PointerLockEscape, connectionGen })
  }

  #reportVisibility({ visibilityState }: Document): void {
    this.#worker.postMessage({
      type: WorkerInType.PageVisibility,
      isHidden: visibilityState === HIDDEN,
    })
  }

  #postKeyPress(
    win: MountedWindow,
    timeMs: number,
    evdev: number,
    masks: { depressed: number; latched: number; locked: number; group: number },
  ): void {
    const target = inputTarget(win)
    this.#userInput.post({
      type: WorkerInType.KeyboardModifiers,
      ...target,
      depressed: masks.depressed,
      latched: masks.latched,
      locked: masks.locked,
      group: masks.group,
    })
    this.#userInput.post({
      type: WorkerInType.KeyboardKey,
      ...target,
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
    if (this.#disposed || this.#focusedWayland !== pending.window) return
    this.#postKeyPress(pending.window, pending.timeMs, pending.evdev, pending)
  }

  #clearPendingPasteKey(): void {
    if (!this.#pendingPasteKey) return
    clearTimeout(this.#pendingPasteKey.timer)
    this.#pendingPasteKey = null
  }

  #releaseHeldKeysOn(win: MountedWindow): void {
    const target = inputTarget(win)
    const released = this.#keyboard.releaseAll()
    for (const key of released.releasedKeycodes) {
      this.#userInput.post({
        type: WorkerInType.KeyboardKey,
        ...target,
        timeMs: Math.round(performance.now()),
        key,
        state: WlKeyboardKeyState.Released,
      })
    }
    if (released.releasedKeycodes.length > 0) {
      this.#userInput.post({
        type: WorkerInType.KeyboardModifiers,
        ...target,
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
      case WorkerOutType.PopupPlacementRequested:
        this.#popups.place(msg.request)
        return
      case WorkerOutType.PopupUnmapped: {
        const popup = this.#popups.unmap(msg.connectionGen, msg.popupId)
        if (!popup) return
        this.#untrackPopupLayer(popup)
        this.#closeRoot(popup)
        return
      }
      case WorkerOutType.SurfaceCommit:
        this.#finishCommit(msg.commitId, this.#applySurfaceCommit(msg.payload))
        return
      case WorkerOutType.SurfaceTreeCommit:
        this.#finishCommit(msg.commitId, this.#applyTreeCommit(msg))
        return
      case WorkerOutType.SubsurfaceRemoved:
        this.#trees.unlink(msg.connectionGen, msg.subsurface)
        this.#fitRoots()
        return
      case WorkerOutType.SurfaceRetired: {
        const key = surfaceKey(msg.connectionGen, msg.surfaceId, msg.surfaceIncarnation)
        this.#disposeSurface(key)
        return
      }
      case WorkerOutType.CursorUpdated:
        this.#applyCursor(msg.cursor)
        return
      case WorkerOutType.FrameTickNeeded:
        this.#scheduleFrameTick()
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
    const focused = this.#focusedWayland
    const isFocused = focused?.connectionGen === event.connectionGen
    const target = focused?.surfaceHost.ownerDocument.activeElement ?? null
    const ownsFocus = this.acceptsInput(target)
    this.#ime.updateState(event, isFocused, ownsFocus)
    if (!isFocused || !focused) return
    this.#syncImeOrigin(focused)
    if (event.surfaceId === focused.surfaceId) this.#settleTextField(focused, event.enabled)
  }

  #syncImeOrigin(win: MountedWindow): void {
    const rect = win.surfaceHost.getBoundingClientRect()
    this.#ime.updateSurfaceOrigin(win.connectionGen, win.surfaceId, rect.left, rect.top)
  }

  /** Where the window geometry of a window is: its popups are placed from there. */
  #windowPlace(windowKey: string): ParentPlace | null {
    const win = this.#windowBySurface.get(windowKey)
    const place = win && this.#wm.placeOf(win.windowId)
    if (!place) return null
    const { x, y } = this.#trees.windowOf(windowKey) ?? CORNER
    const inWindow = (at: Point) => ({ x: Math.round(at.x + x), y: Math.round(at.y + y) })
    return {
      now: inWindow(place.now),
      atRest: inWindow(place.atRest),
      isShown: isVisible(win.surfaceHost) && win.windowId !== this.#heldWindowId,
    }
  }

  #registerToplevel(snapshot: ToplevelRegistration): void {
    const key = toplevelKey(snapshot.connectionGen, snapshot.toplevelId)
    if (this.#windows.has(key)) return
    const windowId = `wl-${++this.#opened}`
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
      toplevelIncarnation: snapshot.toplevelIncarnation,
      surfaceId: snapshot.surfaceId,
      surfaceIncarnation: snapshot.surfaceIncarnation,
      surfaceHost,
      snapshot,
      committed: { width: 0, height: 0 },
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
    if (this.#inputs.has(surfaceHost)) return
    this.#trees.openRoot(key, surfaceHost)
    const input = new SurfaceInput(
      surfaceHost,
      {
        connectionGen,
        rootIncarnation: root.surfaceIncarnation,
        hitTest: (x, y) => this.#hitTest(key, x, y),
        toSurface: (surface, x, y) => this.#trees.toSurface(key, surface, x, y),
        isLocked: (hit) => {
          const canvas = this.#surfaces.get(hit)?.canvas
          return canvas !== undefined && this.#pointerLock.isLockedTo(canvas)
        },
      },
      (message) => {
        this.#pointerLock.reportEnded()
        this.#userInput.post(message)
      },
    )
    this.#inputs.set(surfaceHost, input)
  }

  #hitTest(rootKey: string, x: number, y: number): InputHit | null {
    const hit = this.#trees.hitTest(rootKey, x, y)
    const mounted = hit && this.#surfaces.get(hit.key)
    if (!mounted) return null
    const { connectionGen, surfaceId, surfaceIncarnation } = mounted
    return { ...hit, connectionGen, surfaceId, surfaceIncarnation }
  }

  /**
   * Takes a closed window or popup off the page. Its canvases stay until the worker retires their
   * surfaces: the client may show the subsurfaces again in its next window.
   */
  #closeRoot(root: SurfaceRoot): void {
    const key = surfaceKey(root.connectionGen, root.surfaceId, root.surfaceIncarnation)
    this.#gpu.removeSurface(key)
    this.#inputs.get(root.surfaceHost)?.leave()
    this.#inputs.delete(root.surfaceHost)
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
        parentId: this.#parentWindowId(snapshot),
        contentConstraints: snapshot,
      },
    ])
  }

  #parentWindowId({ connectionGen, parentToplevelId }: ToplevelStateSnapshot): string | null {
    if (parentToplevelId === null) return null
    return this.#windows.get(toplevelKey(connectionGen, parentToplevelId))?.windowId ?? null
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
        parentId: this.#parentWindowId(snap),
        title: toplevelTitle(snap),
        appId: snap.appId,
        contentConstraints: snap,
        committed: win.committed,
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
    this.#wm.unregisterMount(win.windowId, win.surfaceHost)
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
    if (this.#popups.firstGrabbed(popup.connectionGen)) return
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

  /** Has the worker send the next commit of these surfaces, whatever became of this one. */
  #finishCommit(commitId: number, work: Promise<void>): void {
    const finish = () => {
      if (!this.#disposed) this.#worker.postMessage({ type: WorkerInType.CommitDone, commitId })
    }
    void work.then(finish, finish)
  }

  async #applySurfaceCommit(payload: SurfaceCommitPayload): Promise<void> {
    this.#trees.announce(keyOf(payload))
    if (payload.hasFrameCallbacks) this.#scheduleFrameTick()
    const presented = await this.#applyUpdate([payload], ([only]) =>
      only!.surface.displaySurface.presentShm(only!.frame),
    )
    if (presented && payload.hasFrameCallbacks) this.#scheduleFrameTick()
  }

  /** Answers the tree's frame callbacks after its turn, whatever became of it. */
  async #applyTreeCommit({ commitId, group, updates }: TreeCommit): Promise<void> {
    for (const payload of updates) this.#trees.announce(keyOf(payload))
    try {
      const display = await this.#ensureDisplay()
      await this.#applyUpdate(updates, (presented) => {
        const frames = presented.map(({ surface, frame }) => ({
          surface: surface.displaySurface,
          frame,
        }))
        return display.stageRevision(group, commitId, frames)
      })
    } finally {
      if (updates.some((payload) => payload.hasFrameCallbacks)) this.#scheduleFrameTick()
    }
  }

  /**
   * Applies the commits of one update. All waiting comes first: the places and sizes then change in
   * one go, and `present` takes the pixels at once. Returns whether there were any, and the page
   * shows them.
   */
  async #applyUpdate(
    updates: readonly SurfaceCommitPayload[],
    present: (surfaces: readonly PresentedSurface[]) => Promise<unknown>,
  ): Promise<boolean> {
    const arrivals = await Promise.all(updates.map((payload) => this.#receive(payload)))
    if (this.#disposed) return false
    const presented = arrivals.flatMap((arrival) => this.#takeCommit(arrival) ?? [])
    this.#fitRoots(arrivals)
    for (const arrival of arrivals) this.#arriveInRoot(arrival)
    if (presented.length === 0) return false
    try {
      await present(presented)
    } catch (error) {
      this.#handlePresentError(error, presented)
      return false
    }
    for (const { key } of arrivals) this.#mapRoot(key)
    return true
  }

  /** What a commit of a window or popup says about that itself, next to what it covers. */
  #arriveInRoot({ key, payload, frame }: ArrivedCommit): void {
    // A frame answers a configure even if the window covers the same as before.
    const win = frame === CommitFrame.Arrived && this.#windowBySurface.get(key)
    if (win) this.#commitSize(win, win.committed, payload.answers)
    this.#movePopup(key, payload.popupGeometry)
    if (payload.gpu) this.#mapRoot(key)
  }

  /** Waits for a canvas for the commit's pixels, or for its WebGPU frame to be on screen. */
  async #receive(payload: SurfaceCommitPayload): Promise<ArrivedCommit> {
    const key = keyOf(payload)
    if (payload.gpu) {
      const isShown = await this.#gpu.commit(payload)
      return { key, payload, frame: isShown ? CommitFrame.Arrived : CommitFrame.Missing }
    }
    if (payload.pixels) {
      const hasCanvas = this.#surfaces.has(key) || (await this.#mountSurface(payload)) !== null
      return { key, payload, frame: hasCanvas ? CommitFrame.Arrived : CommitFrame.Missing }
    }
    return { key, payload, frame: payload.frameMissing ? CommitFrame.Missing : CommitFrame.None }
  }

  /**
   * Applies all of a commit but its pixels, and returns those if there are any to show. The frame
   * of a closed window or popup is dropped, because its canvas is about to go.
   */
  #takeCommit({ key, payload, frame }: ArrivedCommit): PresentedSurface | null {
    if (!this.#trees.commit(key, payload)) return null
    if (payload.unmapped) {
      this.#unmapSurface(key)
      return null
    }
    this.#trees.draw(key, frame, {
      width: payload.logicalWidth,
      height: payload.logicalHeight,
      windowGeometry: payload.windowGeometry,
    })
    const surface = this.#surfaces.get(key)
    const pixels = toShmFrame(payload)
    return surface && pixels ? { payload, surface, frame: pixels } : null
  }

  /** Fits each window and popup that changed to what its surfaces cover now. */
  #fitRoots(commits: readonly ArrivedCommit[] = []): void {
    for (const fitted of this.#trees.fit()) {
      placeRoot(fitted)
      const win = this.#windowBySurface.get(fitted.key)
      if (!win) continue
      // The text caret goes with the surface, also when the window manager hears nothing below.
      if (fitted.moved && win === this.#focusedWayland) this.#syncImeOrigin(win)
      const commit = commits.find(({ key }) => key === fitted.key)
      const isAnswer = commit && this.#isAnswer(commit, win, fitted.window)
      const answers = isAnswer ? commit.payload.answers : win.answers
      this.#commitSize(win, fitted.window, answers)
    }
  }

  /**
   * Whether a commit of the window itself shows how it answers its last configure: with a frame,
   * or with another size, which a viewport can give it. After any other commit the client may still
   * be about to draw what it agreed to, so the window manager holds on to what it asked for. The
   * client never waits for that.
   */
  #isAnswer({ key, frame }: ArrivedCommit, win: MountedWindow, size: Size): boolean {
    if (frame === CommitFrame.Arrived) return true
    return !this.#trees.isOutdated(key) && !sameSize(win.committed, size)
  }

  /** Frames that change nothing stop here: a 60 FPS client must not cost a WM solve each (#22). */
  #commitSize(win: MountedWindow, { width, height }: Size, answers: ConfigureSerial): void {
    if (sameSize(win.committed, { width, height }) && win.answers === answers) return
    win.committed = { width, height }
    win.answers = answers
    if (!win.mapped) return
    this.#wm.run([{ kind: WmCommandKind.CommitSize, id: win.windowId, width, height, answers }])
  }

  /** A popup goes to its next place together with the frame that the client drew for it. */
  #movePopup(key: string, geometry: Rect | null): void {
    const popup = this.#popups.getBySurfaceKey(key)
    if (!popup || !geometry || this.#trees.isOutdated(key)) return
    this.#popups.move(popup, geometry)
  }

  /** Shows the window or popup of this surface, if it has one, once there is a frame in it. */
  #mapRoot(key: string): void {
    if (!this.#trees.placementOf(key).visible) return
    const win = this.#windowBySurface.get(key)
    if (win) this.#mapWindowInTree(win)
    const popup = this.#popups.getBySurfaceKey(key)
    if (popup) this.#popups.markMapped(popup, true)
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
    this.#trees.clear(key)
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
  async #mountSurface(name: SurfaceName): Promise<MountedSurface | null> {
    const key = keyOf(name)
    const existing = this.#surfaces.get(key)
    if (existing) return existing
    const display = await this.#ensureDisplay()
    if (this.#disposed || !this.#trees.isLive(key)) return null
    const again = this.#surfaces.get(key)
    if (again) return again

    const { connectionGen, surfaceId, surfaceIncarnation } = name
    const canvas = document.createElement('canvas')
    canvas.dataset.surface = String(surfaceId)
    const mounted: MountedSurface = {
      key,
      connectionGen,
      surfaceId,
      surfaceIncarnation,
      canvas,
      displaySurface: display.createSurface(canvas, { imageId: connectionGen }),
      disposed: false,
    }
    this.#surfaces.set(key, mounted)
    placeCanvas(canvas, this.#trees.placementOf(key))
    return mounted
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
