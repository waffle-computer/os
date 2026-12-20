import type { DisplayHost, WaylandRuntimePort } from '../session/wayland'
import {
  DEFAULT_WINDOW_STATE,
  DismissReason,
  KeyForwardResult,
  LayerKind,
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
  type WindowStateKeyValue,
  type WmCommand,
} from '../wm'
import { DocumentClipboard } from './clipboard/document'
import { HostClipboard, type ClipboardExportResult } from './clipboard/host'
import { CursorDomController, type AppliedCursor } from './cursor-dom'
import { GpuHost } from './gpu-host'
import { ImeBridge, type TaggedTextInputState } from './ime-bridge'
import { InputLine } from './input-line'
import {
  createSurfaceCanvas,
  findUnmappedWindow,
  HostDesktops,
  HostKeyboard,
  inputTarget,
  isFullRefreshError,
  isVisible,
  keyOf,
  placeRoot,
  popupChainLayer,
  sameToplevelMetadata,
  SurfaceRebinder,
  toplevelKey,
  toplevelTitle,
  toShmFrame,
  waylandRestoreKey,
  type ArrivedCommit,
  type CompositorDesktop,
  type CompositorHostOptions,
  type CompositorWmPort,
  type MountedSurface,
  type MountedWindow,
  type PresentedSurface,
  type SurfaceName,
  type SurfaceRoot,
  type TreeCommit,
  type WorkerPort,
} from './mounted-surface'
import { PointerLockController } from './pointer-lock'
import { PopupLayer, type MountedPopup, type ParentPlace, type Point } from './popup-layer'
import {
  DEFAULT_OUTPUT_CONFIG,
  type OutputConfig,
  type Rect,
  type ToplevelRegistration,
  type ToplevelStateSnapshot,
} from './ports'
import { DocumentLifecycle, SurfaceInput, TouchContactSeat, type InputHit } from './surface-input'
import { CommitFrame, SurfaceTrees } from './surface-tree'
import { surfaceKey } from './surface-turns'
import {
  WorkerInType,
  WorkerOutType,
  type CursorImagePayload,
  type SurfaceCommitPayload,
  type WorkerOutMessage,
} from './worker-protocol'

const TEXT_FIELD_TAG = 'TEXTAREA'
const INPUT_DISABLED = { ok: false, error: 'Compositor input disabled' } as const
const CORNER = { x: 0, y: 0 } as const

export type { ClipboardExportResult } from './clipboard/host'
export type {
  CompositorDesktop,
  CompositorFrameClock,
  CompositorHostOptions,
  CompositorWmPort,
  WorkerPort,
} from './mounted-surface'

export class CompositorHost {
  readonly #wayland: WaylandRuntimePort
  readonly #gpu: GpuHost
  /** Takes frames and window sizes at once, and the rest through `#userInput`. */
  readonly #worker: WorkerPort
  readonly #userInput: InputLine
  readonly #wm: CompositorWmPort
  readonly #clipboard: HostClipboard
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
    if (mounted) this.#rebinder.place(mounted, placement)
  })
  readonly #rebinder: SurfaceRebinder
  /** The input of each open window and popup, by the element holding its canvases. */
  readonly #inputs = new Map<HTMLElement, SurfaceInput>()
  /** Surface roots retired on their current document until adopted elsewhere or re-entered. */
  readonly #retiredHosts = new WeakMap<HTMLElement, Document>()
  readonly #docs: DocumentLifecycle
  readonly #contacts: TouchContactSeat
  readonly #overlayRoot: HTMLElement
  readonly #clipboardDocs: DocumentClipboard
  readonly #keyboard: HostKeyboard
  readonly #cursors = new CursorDomController()
  readonly #ime: ImeBridge
  readonly #popups: PopupLayer
  /** Per popup root: unregisters it from its connection's chain layer. */
  readonly #popupLayerElements = new Map<string, AbortController>()
  readonly #mainDocument: Document
  readonly #desktops: HostDesktops
  readonly #pointerLock: PointerLockController
  readonly #abort = new AbortController()
  #displayPromise: Promise<DisplayHost> | null = null
  #display: DisplayHost | null = null
  #focusedWayland: MountedWindow | null = null
  /** The window that is dragged. Its popups don't follow it, so they hide meanwhile. */
  #heldWindowId: string | null = null
  /** The focused window, until its app says whether one of its text fields takes typing. */
  #undecided: MountedWindow | null = null
  #inputEnabled = true
  #keyboardEntered = false
  #keyboardFocusGen = 0
  #hasSuspended = false
  /** A lock or move sent before the worker saw the swap belongs to the old view. */
  #pendingResumes = 0
  #disposed = false

  constructor(options: CompositorHostOptions) {
    this.#wayland = options.wayland
    this.#wm = options.wm
    this.#mainDocument = options.container.ownerDocument
    this.#onError = options.onError
    this.#onTextFieldKnown = options.onTextFieldKnown

    const overlayRoot = options.overlayRoot ?? options.container.ownerDocument.body
    this.#overlayRoot = overlayRoot
    this.#docs = new DocumentLifecycle((doc) => this.retireDocument(doc, true))
    this.#docs.watch(overlayRoot.ownerDocument)
    this.#rebinder = new SurfaceRebinder({
      isDisposed: () => this.#disposed,
      isDocumentLive: this.#docs.isLive,
      placementOf: (key) => this.#trees.placementOf(key),
      requestFullRefresh: (surface) => this.#requestSurfaceFullRefresh(surface),
      onCanvasDetached: (canvas) => this.#pointerLock.releaseElement(canvas),
      onError: this.#onError,
    })
    this.#desktops = new HostDesktops(this.#mainDocument, options.wm.clock ?? null, {
      isDocumentLive: this.#docs.isLive,
      onFrameTick: (timestampMs) => {
        if (!this.#disposed) this.#worker.postMessage({ type: WorkerInType.FrameTick, timestampMs })
      },
      onVisibility: (isHidden) => {
        if (!this.#disposed)
          this.#worker.postMessage({ type: WorkerInType.PageVisibility, isHidden })
      },
      onDesktopRetire: (doc) => this.retireDocument(doc, true),
    })
    this.#ime = new ImeBridge(overlayRoot, {
      onCommit: (route, commit) => {
        const win = this.#focusedWayland
        if (
          this.#disposed ||
          !this.#keyboardEntered ||
          !win ||
          win.connectionGen !== route.connectionGen ||
          win.surfaceId !== route.surfaceId ||
          win.surfaceIncarnation !== route.surfaceIncarnation ||
          this.#keyboardFocusGen !== route.focusGen
        )
          return
        this.#userInput.post({
          type: WorkerInType.TextInputCommit,
          ...inputTarget(win),
          focusGen: route.focusGen,
          commit,
        })
      },
      isDocumentLive: this.#docs.isLive,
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
    try {
      this.#worker = createWorker()
    } catch (error) {
      this.#abortPageSetup()
      throw error
    }
    this.#userInput = new InputLine((message) => this.#worker.postMessage(message))
    this.#contacts = new TouchContactSeat((message) => {
      this.#pointerLock.reportEnded()
      this.#userInput.post(message)
    }, this.#docs.isLive)
    this.#clipboard = new HostClipboard(
      this.#userInput,
      options.onClipboardStatus,
      options.onClipboardPending,
    )
    this.#clipboardDocs = new DocumentClipboard({
      acceptsInput: (target) => this.acceptsInput(target),
      onPasteText: (text) => this.importHostClipboardText(text),
      onPasteDone: () => this.#keyboard.flushPendingPasteKey(),
      onCopy: () => void this.exportSelectionToHostClipboard(),
    })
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
      windowDocument: (windowKey) =>
        this.#windowBySurface.get(windowKey)?.surfaceHost.ownerDocument ?? null,
      tell: (placement) => this.#worker.postMessage({ type: WorkerInType.PopupPlaced, placement }),
      outsidePress: ({ grabbed, inside }) =>
        this.#wm.run([
          {
            kind: WmCommandKind.LayerOutsidePress,
            insideLayerIds: inside.map((connectionGen) => popupChainLayer(connectionGen).id),
            scopeLayerIds: grabbed.map((connectionGen) => popupChainLayer(connectionGen).id),
          },
        ]),
      documentRetired: (_doc, grabbedConnections) => this.#dismissRetiredGrabs(grabbedConnections),
      adoptPopup: (popup, targetDoc) =>
        void this.#adoptRootElement(popup.root, popup.surfaceHost, targetDoc, keyOf(popup)),
    })
    try {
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
    } catch (error) {
      this.#abortPageSetup()
      this.#gpu.dispose()
      this.#popups.dispose()
      this.#worker.onmessage = null
      this.#worker.onerror = null
      try {
        this.#worker.terminate()
      } catch {
        // Keep the original Init failure.
      }
      throw error
    }
    this.#keyboard = new HostKeyboard({
      platform: options.platform,
      wayland: this.#wayland,
      userInput: this.#userInput,
      takesText: () => this.imeActive,
      imeTakesKey: (event) => this.#ime.takesKey(event),
      noteKeyForwarded: () => this.#ime.noteKeyForwarded(),
      onEscape: (connectionGen) => this.#endPointerLock(connectionGen),
      liveFocusedWindow: () => this.#liveFocusedWindow(),
      isDisposed: () => this.#disposed,
      onError: this.#onError,
    })
    if (options.inputEnabled === false) this.setInputEnabled(false)
    this.#keyboard.sendKeymap()
    this.#bindGlobalListeners(options.container.ownerDocument)
  }

  /** The page is already listening when worker creation starts. */
  #abortPageSetup(): void {
    this.#disposed = true
    this.#pointerLock.dispose()
    this.#abort.abort()
    this.#desktops.dispose()
    this.#ime.dispose()
    this.#docs.dispose()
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
    return this.#liveFocusedWindow() !== null && this.#ime.enabled && this.#ime.focused
  }

  /** WM selection survives a visit to a host control. Fresh input follows actual DOM focus. */
  acceptsInput(target: EventTarget | null): boolean {
    const win = this.#liveFocusedWindow()
    if (!win || target !== win.surfaceHost.ownerDocument.activeElement) return false
    return (
      target === win.surfaceHost ||
      (this.#ime.isLiveElement(target) && this.#ime.document === win.surfaceHost.ownerDocument)
    )
  }

  /** Whether `target` is the sole live IME field owned by `windowId` in its current live document. */
  ownsImeField(windowId: string, target: EventTarget | null): boolean {
    if (this.#disposed || !this.#inputEnabled) return false
    const win = this.#windowById.get(windowId)
    if (!win || !win.mapped) return false
    const doc = win.surfaceHost.ownerDocument
    if (!this.#docs.isLive(doc) || this.#retiredHosts.get(win.surfaceHost) === doc) return false
    return this.#ime.ownsField(windowId, target, doc)
  }

  get focusedWindowId(): string | null {
    return this.#focusedWayland?.windowId ?? null
  }

  get focusedConnectionGen(): number | null {
    return this.#focusedWayland?.connectionGen ?? null
  }

  get hasPendingClipboardExport(): boolean {
    return this.#clipboard.hasPending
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

  /**
   * Stop input before retiring a presentation. The selected window keeps its keyboard and field.
   * After reattaching, restoreWindowDomFocus can return DOM focus when the host allows it.
   */
  setInputEnabled(enabled: boolean): void {
    if (this.#disposed || enabled === this.#inputEnabled) return
    this.#inputEnabled = enabled
    if (enabled) this.#pendingResumes++
    this.#userInput.post({
      type: WorkerInType.InputEnabled,
      enabled,
      timeMs: Math.round(performance.now()),
    })
    if (enabled) {
      this.#ime.resume()
      if (this.#focusedWayland && !this.#keyboardEntered)
        this.#enterKeyboard(this.#focusedWayland, false)
      return
    }
    this.#hasSuspended = true
    SurfaceInput.suspend(this.#inputs.values(), this.#contacts)
    this.#pointerLock.releaseAll()
    this.#undecided = null
    this.#releaseKeyboard()
    this.#ime.suspend()
    this.#focusedWayland?.surfaceHost.blur()
    this.#clipboard.cancel()
  }

  /** The page lost focus: release the focused client's held keys and pending transfers. */
  handleBlur(): void {
    if (!this.#inputEnabled) return
    this.#releaseKeyboard()
    this.#userInput.post({ type: WorkerInType.CancelSelectionTransfers })
  }

  #releaseKeyboard(): void {
    this.#keyboard.releaseAll(this.#focusedWayland)
  }

  /** Moves a Wayland window to `targetDoc`, rebinding its surfaces to fresh document-local canvases. */
  async moveWindowToDocument(windowId: string, targetDoc: Document): Promise<boolean> {
    if (this.#disposed || !this.#docs.isLive(targetDoc)) return false
    const win = this.#windowById.get(windowId)
    if (!win) return false
    const rebound = await this.#adoptRootElement(
      win.surfaceHost,
      win.surfaceHost,
      targetDoc,
      keyOf(win),
    )
    if (this.#disposed || this.#windowById.get(windowId) !== win) return false
    this.#popups.repositionAll()
    return rebound
  }

  /** Retires one window's active pointer, touch and keyboard routes before adoption or teardown. */
  retireWindowSeat(windowId: string): void {
    const win = this.#windowById.get(windowId)
    if (!win || this.#disposed) return
    this.#retiredHosts.set(win.surfaceHost, win.surfaceHost.ownerDocument)
    for (const surface of this.#mountedInRoot(win.surfaceHost)) {
      this.#pointerLock.releaseElement(surface.canvas)
    }
    const input = this.#inputs.get(win.surfaceHost)
    input?.leave()
    input?.loseTouches()
    if (this.#focusedWayland === win) {
      this.#leaveFocusedKeyboard()
      this.#focusedWayland = null
    }
    this.#ime.clearOwner(win.windowId)
  }

  /** Reactivates a window's input seat after a move or rollback, restoring focus if selected. */
  restoreWindowSeat(windowId: string, focused: boolean): void {
    if (this.#disposed) return
    const win = this.#windowById.get(windowId)
    if (!win || !this.#docs.isLive(win.surfaceHost.ownerDocument)) return
    this.#retiredHosts.delete(win.surfaceHost)
    if (focused) this.handleWindowFocusChanged(windowId, true)
  }

  /** Retires all routes bound to a closing or hiding desktop document. */
  retireDocument(doc: Document, hiding = false): void {
    if (this.#disposed) return
    this.#desktops.forgetDocument(doc)
    if (hiding) this.#docs.markHiding(doc)
    else this.#docs.unwatch(doc)
    this.#pointerLock.retireDocument(doc)
    this.#contacts.loseDocument(doc)
    for (const [host, input] of this.#inputs) {
      if (host.ownerDocument !== doc) continue
      this.#retiredHosts.set(host, doc)
      input.leave()
    }
    if (this.#focusedWayland?.surfaceHost.ownerDocument === doc) {
      this.#leaveFocusedKeyboard()
      this.#focusedWayland = null
    }
    this.#ime.retireDocument(doc, hiding)
    this.#clipboardDocs.unbind(doc)
    this.#popups.retireDocument(doc)
  }

  handleWindowFocusChanged(focusedId: string | null, takeFocus = true): void {
    if (this.#disposed) return
    const candidate = focusedId ? (this.#windowById.get(focusedId) ?? null) : null
    const next =
      candidate && this.#docs.isLive(candidate.surfaceHost.ownerDocument) ? candidate : null
    if (this.#focusedWayland === next) {
      if (
        !next ||
        (this.#keyboardEntered &&
          !this.#ime.isDead &&
          this.#ime.document === next.surfaceHost.ownerDocument)
      )
        return
    }
    this.#leaveFocusedKeyboard()
    this.#focusedWayland = next
    if (!next) return
    this.#retiredHosts.delete(next.surfaceHost)
    if (this.#inputEnabled) this.#enterKeyboard(next, takeFocus)
  }

  #leaveFocusedKeyboard(): void {
    if (this.#inputEnabled) {
      this.#userInput.post({ type: WorkerInType.CancelSelectionTransfers })
      this.#releaseKeyboard()
    }
    if (this.#focusedWayland && this.#keyboardEntered) {
      this.#ime.leaveFocus()
      this.#userInput.post({
        type: WorkerInType.KeyboardLeave,
        connectionGen: this.#focusedWayland.connectionGen,
        surfaceId: this.#focusedWayland.surfaceId,
      })
    }
    this.#keyboardEntered = false
    this.#undecided = null
  }

  #enterKeyboard(next: MountedWindow, takeFocus: boolean): void {
    const doc = next.surfaceHost.ownerDocument
    if (!this.#docs.watch(doc)) return
    const focusGen = ++this.#keyboardFocusGen
    const keepsTextField = takeFocus && this.#keepsTextField(next)
    const hostRoot =
      doc === this.#overlayRoot.ownerDocument && this.#overlayRoot.isConnected
        ? this.#overlayRoot
        : doc.body
    this.#clipboardDocs.bind(doc)
    if (
      !this.#ime.beginFocus({ ...inputTarget(next), focusGen, windowId: next.windowId }, hostRoot)
    )
      return
    this.#keyboardEntered = true
    this.#undecided = keepsTextField ? next : null
    this.#userInput.post({
      type: WorkerInType.KeyboardEnter,
      ...inputTarget(next),
      keys: this.#keyboard.heldKeycodes,
      focusGen,
    })
    if (keepsTextField) {
      this.#ime.focus()
      return
    }
    if (takeFocus && doc.activeElement !== next.surfaceHost) {
      next.surfaceHost.focus({ preventScroll: true })
    }
  }

  #liveFocusedWindow(): MountedWindow | null {
    if (this.#disposed || !this.#inputEnabled || !this.#keyboardEntered) return null
    const win = this.#focusedWayland
    if (!win) return null
    const doc = win.surfaceHost.ownerDocument
    if (!this.#docs.isLive(doc) || this.#retiredHosts.get(win.surfaceHost) === doc) return null
    return win
  }

  #acceptsRootInput(host: HTMLElement): boolean {
    if (this.#disposed || !this.#inputEnabled) return false
    const doc = host.ownerDocument
    const retiredDoc = this.#retiredHosts.get(host)
    if (retiredDoc !== undefined) {
      if (retiredDoc === doc) return false
      this.#retiredHosts.delete(host)
    }
    return this.#docs.watch(doc)
  }

  /**
   * Whether the app in this window, which has the focus or is about to get it, has yet to say if
   * one of its text fields takes typing. Until then the page's focus stays in a text field, so an
   * on-screen keyboard neither closes nor opens again and nothing is laid out for it twice.
   */
  awaitsTextField(windowId: string): boolean {
    if (!this.#inputEnabled) return false
    const win = this.#windowById.get(windowId)
    if (!win || !this.#docs.isLive(win.surfaceHost.ownerDocument)) return false
    return win === this.#focusedWayland ? win === this.#undecided : this.#keepsTextField(win)
  }

  /** Focus moves from a text field to an app that is not known to have one. */
  #keepsTextField(win: MountedWindow): boolean {
    const doc = win.surfaceHost.ownerDocument
    return this.#docs.isLive(doc) && doc.activeElement?.tagName === TEXT_FIELD_TAG
  }

  /** The app has handled the focus: without a text field, the page's focus goes to its surface. */
  #settleTextField(win: MountedWindow, enabled: boolean): void {
    if (this.#undecided !== win) return
    this.#undecided = null
    if (!enabled && this.#ime.focused && this.#docs.isLive(win.surfaceHost.ownerDocument))
      win.surfaceHost.focus({ preventScroll: true })
    this.#onTextFieldKnown?.()
  }

  restoreWindowDomFocus(windowId: string): void {
    const win = this.#liveFocusedWindow()
    if (!win || win.windowId !== windowId) return
    const target =
      this.#ime.enabledFor(win) || this.#undecided === win ? this.#ime.element : win.surfaceHost
    if (!target || !this.#docs.isLive(target.ownerDocument)) return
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
    const focused = this.#liveFocusedWindow()
    if (focused) this.#ime.syncOrigin(focused.surfaceHost, focused)
  }

  handleKeyDown(event: KeyboardEvent): KeyForwardResultValue {
    const win = this.#liveFocusedWindow()
    if (!win) return KeyForwardResult.Ignored
    return this.#keyboard.handleKeyDown(win, event)
  }

  handleKeyUp(event: KeyboardEvent): boolean {
    const win = this.#liveFocusedWindow()
    if (!win) return false
    return this.#keyboard.handleKeyUp(win, event)
  }

  importHostClipboardText(text: string | null): void {
    if (!this.#inputEnabled) return
    this.#userInput.post({ type: WorkerInType.SetHostSelection, text })
  }

  readActiveSelectionText(mimeType?: string): Promise<ClipboardExportResult> {
    if (!this.#inputEnabled) return Promise.resolve(INPUT_DISABLED)
    return this.#clipboard.read(mimeType)
  }

  exportSelectionToHostClipboard(
    writeClipboard?: (text: string) => Promise<void>,
  ): Promise<ClipboardExportResult> {
    if (!this.#inputEnabled) return Promise.resolve(INPUT_DISABLED)
    return this.#clipboard.export(writeClipboard)
  }

  confirmPendingClipboardExport(
    writeClipboard?: (text: string) => Promise<void>,
  ): Promise<ClipboardExportResult> {
    if (!this.#inputEnabled) return Promise.resolve(INPUT_DISABLED)
    return this.#clipboard.confirm(writeClipboard)
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#inputEnabled = false
    this.#pointerLock.dispose()
    this.#abort.abort()
    this.#gpu.dispose()
    this.#desktops.dispose()
    this.#clipboard.cancel()
    try {
      this.#worker.postMessage({ type: WorkerInType.Dispose })
    } catch {
      // Worker may already be terminated.
    }
    this.#worker.onmessage = null
    this.#worker.onerror = null
    this.#worker.terminate()
    this.#rebinder.dispose()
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
    this.#contacts.dispose()
    this.#clipboardDocs.dispose()
    this.#focusedWayland = null
    this.#undecided = null
    this.#keyboard.clearPendingPasteKey()
    this.#cursors.dispose()
    this.#ime.dispose()
    this.#docs.dispose()
    for (const registration of this.#popupLayerElements.values()) registration.abort()
    this.#popupLayerElements.clear()
    this.#popups.dispose()
  }

  #bindGlobalListeners(doc: Document): void {
    const signal = this.#abort.signal
    this.#desktops.bindVisibility(doc, signal)
    this.#wm.observeDesktops?.((desktop) => this.#attachDesktop(desktop), signal)
    if (this.#docs.watch(doc)) this.#clipboardDocs.bind(doc)
  }

  /** Follow the click that may start a lock in the worker, even if its request has yet to arrive. */
  #endPointerLock(connectionGen: number): void {
    this.#userInput.post({ type: WorkerInType.PointerLockEscape, connectionGen })
  }

  #attachDesktop(desktop: CompositorDesktop): void {
    if (this.#disposed || desktop.lifetime.aborted) return
    const doc = desktop.overlayRoot.ownerDocument
    if (!this.#docs.watch(doc)) return
    const signal = this.#desktops.attach(desktop, this.#abort.signal)
    if (!signal) return
    this.#pointerLock.observeDocument(doc)
    this.#popups.attachDocument(desktop.overlayRoot, desktop.area, desktop.lifetime)
    desktop.onResize?.((area) => this.#popups.setDocumentArea(doc, area), signal)
  }

  #dismissRetiredGrabs(grabbedConnections: readonly number[]): void {
    if (this.#disposed) return
    for (const connectionGen of grabbedConnections) {
      const first = this.#popups.firstGrabbed(connectionGen)
      if (first) this.#userInput.post({ type: WorkerInType.DismissPopups, ...inputTarget(first) })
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
      case WorkerOutType.InputResumed:
        this.#pendingResumes--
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
        const allowed =
          this.#inputEnabled && !this.#pendingResumes && !this.#rebinder.hasPending(key)
        const canvas = allowed ? this.#surfaces.get(key)?.canvas : undefined
        const target = canvas && this.#docs.isLive(canvas.ownerDocument) ? canvas : undefined
        this.#pointerLock.request(msg, target)
        return
      }
      case WorkerOutType.PointerLockCancel:
        this.#pointerLock.cancel(msg.connectionGen, msg.token)
        return
      case WorkerOutType.TextInputState:
        this.#handleTextInputState(msg)
        return
      case WorkerOutType.TouchCancelSettled:
        this.#contacts.settleCancel(msg.connectionGen, msg.token, msg.cancelled)
        return
      case WorkerOutType.SelectionChanged:
        return
      case WorkerOutType.SelectionReadResult:
        this.#clipboard.receive(msg)
        return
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

  #handleTextInputState(tagged: TaggedTextInputState): void {
    const focused = this.#liveFocusedWindow()
    const isFocused = focused?.connectionGen === tagged.event.connectionGen
    const target = focused?.surfaceHost.ownerDocument.activeElement ?? null
    const applied = this.#ime.applyState(
      tagged,
      isFocused,
      this.acceptsInput(target),
      focused?.surfaceHost ?? null,
    )
    if (!applied || !focused) return
    if (tagged.event.surfaceId === focused.surfaceId) {
      this.#settleTextField(focused, tagged.event.enabled)
    }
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
      document: win.surfaceHost.ownerDocument,
    }
  }

  #registerToplevel(snapshot: ToplevelRegistration): void {
    const key = toplevelKey(snapshot.connectionGen, snapshot.toplevelId)
    if (this.#windows.has(key)) return
    const windowId = `wl-${++this.#opened}`
    const targetDoc = this.#resolveTransientTarget(snapshot).document
    const surfaceHost = targetDoc.createElement('div')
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
        acceptsInput: () => this.#acceptsRootInput(surfaceHost),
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
      this.#hasSuspended,
      this.#contacts,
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
    const input = this.#inputs.get(root.surfaceHost)
    input?.leave()
    input?.loseTouches()
    this.#inputs.delete(root.surfaceHost)
    this.#retiredHosts.delete(root.surfaceHost)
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
    if (this.#inputEnabled && !this.#pendingResumes && win?.mapped)
      this.#wm.adopt(win.windowId, edge)
  }

  #resolveTransientTarget(snapshot: ToplevelStateSnapshot) {
    const parentId = this.#parentWindowId(snapshot)
    const parent = parentId ? (this.#windowById.get(parentId) ?? null) : null
    return this.#desktops.resolveTransientTarget(
      parent?.surfaceHost ?? null,
      parentId ? this.#wm.outputOf?.(parentId) : undefined,
    )
  }

  #mapWindowInTree(win: MountedWindow): void {
    if (win.mapped) return
    win.mapped = true
    const snap = win.snapshot
    const cursor = this.#cursors.getApplied(win.connectionGen)
    if (cursor) win.surfaceHost.style.cursor = cursor.css
    win.restoreKey = waylandRestoreKey(snap.appId, this.#mappedRestoreKeys())
    const parentId = this.#parentWindowId(snap)
    const target = this.#resolveTransientTarget(snap)
    void this.#adoptRootElement(win.surfaceHost, win.surfaceHost, target.document, keyOf(win))
    this.#wm.registerMount(win.windowId, win.surfaceHost)
    this.#wm.run([
      {
        kind: WmCommandKind.AddWindow,
        id: win.windowId,
        windowKind: WindowKind.Wayland,
        output: target.output,
        restoreKey: win.restoreKey,
        parentId,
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
    this.#ime.clearOwner(win.windowId)
    this.#windows.delete(key)
    this.#windowById.delete(win.windowId)
    this.#windowBySurface.delete(surfKey)
    this.#unmapWindow(win)
    win.surfaceHost.remove()
  }

  #cleanupClient(connectionGen: number): void {
    this.#pointerLock.releaseConnection(connectionGen)
    this.#contacts.cleanupConnection(connectionGen)
    this.#gpu.disconnect(connectionGen)
    this.#cursors.cleanupConnection(connectionGen)
    if (this.#ime.activeConnectionGen === connectionGen) {
      this.#ime.leaveFocus()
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
    await this.#resolveUnmappedRoots(arrivals)
    if (this.#disposed) return false
    for (const arrival of arrivals) this.#arriveInRoot(arrival)
    const recovering = this.#rebinder.recoverCommits(
      arrivals.map(({ key }) => key),
      (key) => this.#surfaces.get(key),
      (root) => this.#trees.keysInRoot(root),
    )
    if (recovering) {
      await recovering
      if (this.#disposed) return false
    }
    const ready = presented.filter(({ surface }) => this.#rebinder.canPresent(surface))
    if (ready.length === 0) return false
    try {
      await present(ready)
    } catch (error) {
      this.#handlePresentError(error, ready)
      return false
    }
    for (const { key } of arrivals) this.#mapRoot(key)
    return true
  }

  /** Adopts any unmapped root whose document retired or diverged before presenting its first frame. */
  async #resolveUnmappedRoots(arrivals: readonly ArrivedCommit[]): Promise<void> {
    const seen = new Set<MountedWindow>()
    const pending: Promise<boolean>[] = []
    for (const { key } of arrivals) {
      const win = findUnmappedWindow(key, this.#windowBySurface, this.#windows.values(), (k) =>
        this.#trees.placementOf(k),
      )
      if (!win || seen.has(win)) continue
      seen.add(win)
      const targetDoc = this.#resolveTransientTarget(win.snapshot).document
      if (win.surfaceHost.ownerDocument === targetDoc) continue
      pending.push(this.#adoptRootElement(win.surfaceHost, win.surfaceHost, targetDoc, keyOf(win)))
    }
    if (pending.length > 0) await Promise.all(pending)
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
      if (fitted.moved && win === this.#liveFocusedWindow()) {
        this.#ime.syncOrigin(win.surfaceHost, win)
      }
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
      this.#requestSurfaceFullRefresh(payload)
    }
  }

  #requestSurfaceFullRefresh(surface: SurfaceName): void {
    if (this.#disposed) return
    this.#worker.postMessage({
      type: WorkerInType.SurfaceFullRefresh,
      ...inputTarget(surface),
    })
  }

  #adoptRootElement(
    container: HTMLElement,
    surfaceHost: HTMLElement,
    targetDoc: Document,
    rootKey: string,
  ): Promise<boolean> {
    return this.#rebinder.adoptRoot(
      container,
      surfaceHost,
      targetDoc,
      rootKey,
      (root) => this.#mountedInRoot(root),
      (key) => this.#surfaces.has(key),
    )
  }

  #mountedInRoot(root: HTMLElement): MountedSurface[] {
    const list: MountedSurface[] = []
    for (const key of this.#trees.keysInRoot(root)) {
      const surface = this.#surfaces.get(key)
      if (surface && !surface.disposed) list.push(surface)
    }
    return list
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
    const placement = this.#trees.placementOf(key)
    const rootDoc = placement.root?.ownerDocument
    const initialDoc = rootDoc && this.#docs.isLive(rootDoc) ? rootDoc : this.#mainDocument
    const canvas = createSurfaceCanvas(initialDoc, surfaceId)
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
    this.#rebinder.place(mounted, this.#trees.placementOf(key))
    return mounted
  }

  #disposeSurface(key: string): void {
    this.#gpu.removeSurface(key)
    this.#trees.forget(key)
    this.#rebinder.forget(key)
    const mounted = this.#surfaces.get(key)
    if (!mounted) return
    this.#surfaces.delete(key)
    mounted.disposed = true
    this.#pointerLock.releaseElement(mounted.canvas)
    mounted.displaySurface.unmap()
    mounted.displaySurface.dispose()
    this.#rebinder.detach(mounted.canvas)
  }

  #scheduleFrameTick(): void {
    this.#desktops.scheduleFrameTick()
  }
}
