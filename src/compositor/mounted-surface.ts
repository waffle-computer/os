import { detectPlatform, type Platform } from '@shaulavo/hotkeys'
import type {
  DisplayFormatValue,
  DisplayHostShmFrame,
  DisplayHostSinkRebindResult,
  DisplayHostSurface,
  WaylandRuntimePort,
} from '../session/wayland'
import {
  KeyForwardResult,
  KeyboardStateTracker,
  LayerKind,
  MAIN_OUTPUT,
  mapKeyboardCodeToEvdev,
  type ConfigureSerial,
  type KeyForwardResultValue,
  type LayerEntry,
  type ResizeEdgeValue,
  type Size,
  type WindowPlace,
  type WindowStateSet,
  type WmCommand,
} from '../wm'
import type { InputLine } from './input-line'
import type { MountedPopup } from './popup-layer'
import type { OutputConfig, Rect, ToplevelStateSnapshot } from './ports'
import { WlKeyboardKeyState } from './protocol/enums'
import type { CommitFrameValue, FittedRoot, Placement } from './surface-tree'
import { surfaceKey } from './surface-turns'
import {
  WorkerInType,
  type InputTarget,
  type SurfaceCommitPayload,
  type WorkerInMessage,
  type WorkerOutMessage,
  type WorkerOutType,
} from './worker-protocol'
import { xkbKeymapBytes } from './xkb-keymap'

const CANVAS_TAG = 'canvas'
const CANVAS_TAG_UPPER = 'CANVAS'
const FULL_REFRESH_CODE = 'full-refresh-required'
/** Of computed styles. */
const VISIBLE = 'visible'
const HIDDEN: DocumentVisibilityState = 'hidden'
const VISIBILITY_CHANGE_EVENT = 'visibilitychange'
const ABORT_EVENT = 'abort'
const ESCAPE_KEY = 'Escape'
const PROCESS_KEY = 'Process'
const PASTE_LETTER = 'v'
const BROWSER_SHORTCUT_LETTERS = new Set(['c', PASTE_LETTER, 'x', 't', 'w', 'r', 'l', 'n'])

/** A client surface on the page. */
export interface MountedSurface {
  readonly key: string
  readonly connectionGen: number
  readonly surfaceId: number
  readonly surfaceIncarnation: number
  canvas: HTMLCanvasElement
  readonly displaySurface: DisplayHostSurface
  /** Set before its display surface is disposed, which cancels its presents in flight. */
  disposed: boolean
}

export interface WorkerPort {
  onmessage: ((event: MessageEvent<WorkerOutMessage>) => void) | null
  onerror: ((event: ErrorEvent) => void) | null
  postMessage(message: WorkerInMessage, transfer?: Transferable[]): void
  terminate(): void
}

/** Frame clock and multi-document visibility source shared with the shell. */
export interface CompositorFrameClock {
  requestFrame(callback: () => void): number
  cancelFrame(handle: number): void
  now(): number
  readonly isHidden: boolean
  subscribeVisibility(listener: (isHidden: boolean) => void, signal: AbortSignal): void
}

/** An attached secondary desktop document that hosts its own popup overlay. */
export interface CompositorDesktop {
  readonly id: string
  readonly overlayRoot: HTMLElement
  readonly area: Size
  readonly lifetime: AbortSignal
  onResize?(listener: (area: Size) => void, signal: AbortSignal): void
}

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
  readonly clock?: CompositorFrameClock
  observeDesktops?(listener: (desktop: CompositorDesktop) => void, signal: AbortSignal): void
  outputOf?(windowId: string): string | undefined
}

export interface CompositorHostOptions {
  /** Defaults to true. A host may begin serving clients before its first presentation. */
  readonly inputEnabled?: boolean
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
export type SurfaceName = InputTarget

/** One surface's part in a present. */
export interface PresentedSurface {
  readonly payload: SurfaceCommitPayload
  readonly surface: MountedSurface
  readonly frame: DisplayHostShmFrame
}

export type TreeCommit = Extract<
  WorkerOutMessage,
  { readonly type: typeof WorkerOutType.SurfaceTreeCommit }
>

export interface ArrivedCommit {
  readonly key: string
  readonly payload: SurfaceCommitPayload
  readonly frame: CommitFrameValue
}

export interface MountedWindow {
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

/** A window or popup: its surface, and the element that holds the canvases of the surface's tree. */
export type SurfaceRoot = Pick<
  MountedWindow | MountedPopup,
  'connectionGen' | 'surfaceId' | 'surfaceIncarnation' | 'surfaceHost'
>

export function isVisible(element: HTMLElement): boolean {
  return element.ownerDocument.defaultView?.getComputedStyle(element).visibility === VISIBLE
}

export function createSurfaceCanvas(doc: Document, surfaceId: number): HTMLCanvasElement {
  const canvas = doc.createElement(CANVAS_TAG)
  canvas.dataset.surface = String(surfaceId)
  return canvas
}

export function adoptElement(doc: Document, element: HTMLElement): void {
  if (element.ownerDocument === doc) return
  if (typeof doc.adoptNode === 'function') doc.adoptNode(element)
}

/** Only the identity crosses to the worker, even when it comes from a mounted window. */
export function inputTarget({
  connectionGen,
  surfaceId,
  surfaceIncarnation,
}: SurfaceName): InputTarget {
  return { connectionGen, surfaceId, surfaceIncarnation }
}

export function keyOf(name: SurfaceName): string {
  return surfaceKey(name.connectionGen, name.surfaceId, name.surfaceIncarnation)
}

export function toplevelKey(connectionGen: number, toplevelId: number): string {
  return `${connectionGen}:${toplevelId}`
}

export function findUnmappedWindow(
  key: string,
  windowBySurface: ReadonlyMap<string, MountedWindow>,
  windows: Iterable<MountedWindow>,
  placementOf: (key: string) => Placement<HTMLElement>,
): MountedWindow | null {
  const direct = windowBySurface.get(key)
  if (direct) return direct.mapped ? null : direct
  const root = placementOf(key).root
  if (!root) return null
  for (const win of windows) {
    if (!win.mapped && win.surfaceHost === root) return win
  }
  return null
}

export function toShmFrame(payload: SurfaceCommitPayload): DisplayHostShmFrame | null {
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

export function isFullRefreshError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === FULL_REFRESH_CODE
  )
}

export function toplevelTitle(snapshot: ToplevelStateSnapshot): string {
  return snapshot.title || snapshot.appId || 'Wayland Window'
}

export function sameToplevelMetadata(a: ToplevelStateSnapshot, b: ToplevelStateSnapshot): boolean {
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
export function popupChainLayer(connectionGen: number): LayerEntry {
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
export function waylandRestoreKey(appId: string, taken: ReadonlySet<string>): string | null {
  if (!appId) return null
  for (let ordinal = 1; ; ordinal++) {
    const key = `wl:${appId}:${ordinal}`
    if (!taken.has(key)) return key
  }
}

/**
 * Puts a surface's canvas where the tree has it. The root's canvas is in the flow of its element,
 * and the others are placed around it.
 */
export function placeCanvas(canvas: HTMLCanvasElement, placement: Placement<HTMLElement>): void {
  const { root, x, y, width, height, z, visible } = placement
  if (!root) {
    canvas.remove()
    return
  }
  const isRoot = z === 0
  canvas.className = isRoot ? 'wayland-canvas' : 'wayland-subsurface-canvas'
  canvas.style.visibility = visible ? '' : 'hidden'
  canvas.style.width = `${Math.max(1, width)}px`
  canvas.style.height = `${Math.max(1, height)}px`
  if (!isRoot) {
    canvas.style.left = `${x}px`
    canvas.style.top = `${y}px`
    canvas.style.zIndex = String(z)
  }
  if (canvas.parentElement !== root) root.append(canvas)
}

/** Shows only the part of `element`, a surface of size `surface`, that is the window. */
function cropToWindow(element: HTMLElement, surface: Size, { x, y, width, height }: Rect): void {
  const right = surface.width - x - width
  const bottom = surface.height - y - height
  const whole = x === 0 && y === 0 && right === 0 && bottom === 0
  element.style.left = `${-x}px`
  element.style.top = `${-y}px`
  element.style.clipPath = whole ? '' : `inset(${y}px ${right}px ${bottom}px ${x}px)`
}

/** Sizes the element of a window or popup, and puts the part that is its window in its corner. */
export function placeRoot({ value, surface, window }: FittedRoot<HTMLElement>): void {
  value.style.width = `${surface.width}px`
  value.style.height = `${surface.height}px`
  cropToWindow(value, surface, window)
}

export interface HostDesktopsCallbacks {
  readonly isDocumentLive: (doc: Document) => boolean
  readonly onFrameTick: (timestampMs: number) => void
  readonly onVisibility: (isHidden: boolean) => void
  readonly onDesktopRetire: (doc: Document) => void
}

export interface TransientTarget {
  readonly output: string
  readonly document: Document
}

/**
 * Coordinates multi-desktop compositor liveness: dual-clock frame ticks, aggregate visibility,
 * live secondary desktop documents, and transient toplevel placement fallback.
 */
export class HostDesktops {
  readonly #mainDocument: Document
  readonly #clock: CompositorFrameClock | null
  readonly #callbacks: HostDesktopsCallbacks
  /** Live secondary desktop documents by output id, removed as soon as their lifetime aborts. */
  readonly #liveDesktops = new Map<string, Document>()
  #frameNeeded = false
  #rafId: number | null = null
  #lastHidden: boolean | null = null
  #lastTickMs = 0
  #disposed = false

  constructor(
    mainDocument: Document,
    clock: CompositorFrameClock | null,
    callbacks: HostDesktopsCallbacks,
  ) {
    this.#mainDocument = mainDocument
    this.#clock = clock
    this.#callbacks = callbacks
  }

  bindVisibility(doc: Document, signal: AbortSignal): void {
    if (this.#clock) {
      this.#clock.subscribeVisibility((isHidden) => this.#postVisibility(isHidden), signal)
      this.#postVisibility(this.#clock.isHidden)
      return
    }
    doc.addEventListener(VISIBILITY_CHANGE_EVENT, () => this.#reportVisibility(doc), { signal })
    this.#reportVisibility(doc)
  }

  attach(desktop: CompositorDesktop, hostSignal: AbortSignal): AbortSignal | null {
    if (this.#disposed || desktop.lifetime.aborted) return null
    const doc = desktop.overlayRoot.ownerDocument
    if (!this.#callbacks.isDocumentLive(doc)) return null
    this.#liveDesktops.set(desktop.id, doc)
    desktop.lifetime.addEventListener(
      ABORT_EVENT,
      () => {
        if (this.#liveDesktops.get(desktop.id) === doc) this.#liveDesktops.delete(desktop.id)
        this.#callbacks.onDesktopRetire(doc)
      },
      { once: true, signal: hostSignal },
    )
    return AbortSignal.any([hostSignal, desktop.lifetime])
  }

  forgetDocument(doc: Document): void {
    for (const [id, liveDoc] of this.#liveDesktops) {
      if (liveDoc === doc) this.#liveDesktops.delete(id)
    }
  }

  resolveTransientTarget(
    parentHost: HTMLElement | null,
    parentOutput: string | undefined,
  ): TransientTarget {
    const fallback: TransientTarget = { output: MAIN_OUTPUT, document: this.#mainDocument }
    if (!parentHost || !parentOutput || parentOutput === MAIN_OUTPUT) return fallback
    const desktopDoc = this.#liveDesktops.get(parentOutput)
    if (!desktopDoc || !this.#callbacks.isDocumentLive(desktopDoc)) return fallback
    if (parentHost.ownerDocument !== desktopDoc) return fallback
    return { output: parentOutput, document: desktopDoc }
  }

  scheduleFrameTick(): void {
    this.#frameNeeded = true
    if (this.#rafId !== null || this.#disposed) return
    const deliver = (timestamp?: number) => {
      this.#rafId = null
      if (this.#disposed || !this.#frameNeeded) return
      this.#frameNeeded = false
      const raw = this.#clock ? this.#clock.now() : (timestamp ?? performance.now())
      const timestampMs = Math.max(this.#lastTickMs, Math.round(raw))
      this.#lastTickMs = timestampMs
      this.#callbacks.onFrameTick(timestampMs)
    }
    this.#rafId = this.#clock
      ? this.#clock.requestFrame(() => deliver())
      : requestAnimationFrame(deliver)
  }

  dispose(): void {
    this.#disposed = true
    if (this.#rafId !== null) {
      if (this.#clock) this.#clock.cancelFrame(this.#rafId)
      else cancelAnimationFrame(this.#rafId)
      this.#rafId = null
    }
    this.#frameNeeded = false
    this.#liveDesktops.clear()
  }

  #reportVisibility(doc: Document): void {
    this.#postVisibility(doc.hidden || doc.visibilityState === HIDDEN)
  }

  #postVisibility(isHidden: boolean): void {
    if (this.#disposed || this.#lastHidden === isHidden) return
    this.#lastHidden = isHidden
    this.#callbacks.onVisibility(isHidden)
  }
}

export interface SurfaceRebinderCallbacks {
  readonly isDisposed: () => boolean
  readonly isDocumentLive: (doc: Document) => boolean
  readonly placementOf: (key: string) => Placement<HTMLElement>
  readonly requestFullRefresh: (surface: MountedSurface) => void
  readonly onCanvasDetached?: (canvas: HTMLCanvasElement) => void
  readonly onError?: (message: string) => void
}

interface PendingRebind {
  readonly seq: number
  readonly targetDoc: Document
  readonly promise: Promise<boolean>
}

function detachRootCanvases(
  surfaceHost: HTMLElement,
  mounted: readonly MountedSurface[],
  rebinder: SurfaceRebinder,
): void {
  for (const surface of mounted) rebinder.detach(surface.canvas, true)
  for (const child of Array.from(surfaceHost.children)) {
    if (child.tagName.toUpperCase() === CANVAS_TAG_UPPER) child.remove()
  }
}

/**
 * Coordinates cross-document `DisplaySurface.rebindSink(freshCanvas)` replacements so
 * transferred `<canvas>` sinks are never moved across documents via `adoptNode`.
 */
export class SurfaceRebinder {
  readonly #callbacks: SurfaceRebinderCallbacks
  readonly #pending = new Map<string, PendingRebind>()
  /** Live surfaces whose latest `rebindSink` failed and still need a target-document sink. */
  readonly #failed = new Set<string>()
  #nextSeq = 0

  constructor(callbacks: SurfaceRebinderCallbacks) {
    this.#callbacks = callbacks
  }

  hasPending(key: string): boolean {
    return this.#pending.has(key)
  }

  forget(key: string): void {
    this.#pending.delete(key)
    this.#failed.delete(key)
  }

  dispose(): void {
    this.#pending.clear()
    this.#failed.clear()
  }

  /**
   * Detaches `canvas`. Leaves a focused canvas undisturbed inside a dying document during Phase 1
   * retirement unless `force` is set (Phase 2 pre-adoption separation).
   */
  detach(canvas: HTMLCanvasElement, force = false): void {
    const doc = canvas.ownerDocument
    if (!force && !this.#callbacks.isDocumentLive(doc) && doc.activeElement === canvas) return
    canvas.remove()
    this.#callbacks.onCanvasDetached?.(canvas)
  }

  /**
   * Places `mounted` into `placement.root`, replacing its canvas sink via `rebindSink` whenever
   * `placement.root.ownerDocument` differs from the current or in-flight sink document.
   */
  place(mounted: MountedSurface, placement: Placement<HTMLElement>): void {
    if (mounted.disposed || this.#callbacks.isDisposed()) return
    const { root } = placement
    if (!root) {
      this.detach(mounted.canvas)
      return
    }
    const targetDoc = root.ownerDocument
    const pending = this.#pending.get(mounted.key)
    if (pending) {
      if (mounted.canvas.ownerDocument !== targetDoc) this.detach(mounted.canvas)
      if (pending.targetDoc !== targetDoc) void this.rebind(mounted, targetDoc)
      return
    }
    if (mounted.canvas.ownerDocument === targetDoc) {
      this.#failed.delete(mounted.key)
      placeCanvas(mounted.canvas, placement)
      return
    }
    this.detach(mounted.canvas)
    void this.rebind(mounted, targetDoc)
  }

  /** Retries `rebindSink` for a placed surface whose sink is missing or bound to another doc. */
  recover(mounted: MountedSurface, placement: Placement<HTMLElement>): Promise<boolean> | null {
    if (mounted.disposed || this.#callbacks.isDisposed()) return null
    const { root } = placement
    if (!root) return null
    const targetDoc = root.ownerDocument
    if (!this.#callbacks.isDocumentLive(targetDoc)) return null
    const pending = this.#pending.get(mounted.key)
    if (pending) {
      return pending.targetDoc === targetDoc ? null : this.rebind(mounted, targetDoc)
    }
    if (mounted.canvas.ownerDocument === targetDoc && !this.#failed.has(mounted.key)) {
      if (mounted.canvas.parentElement !== root) placeCanvas(mounted.canvas, placement)
      return null
    }
    this.detach(mounted.canvas)
    return this.rebind(mounted, targetDoc)
  }

  /** Recovers any committed surface (or failed sibling in the same root) before presenting. */
  recoverCommits(
    keys: readonly string[],
    surfaceOf: (key: string) => MountedSurface | undefined,
    keysInRoot: (root: HTMLElement) => readonly string[],
  ): Promise<unknown> | null {
    const pending: Promise<boolean>[] = []
    const seen = new Set<string>()
    for (const key of keys) {
      this.#queueRecovery(key, seen, surfaceOf, pending)
      if (!this.#failed.size) continue
      const { root } = this.#callbacks.placementOf(key)
      if (!root) continue
      for (const siblingKey of keysInRoot(root)) {
        this.#queueRecovery(siblingKey, seen, surfaceOf, pending)
      }
    }
    return pending.length > 0 ? Promise.all(pending) : null
  }

  /** True when `surface` has a live sink matching its current placement document (or in flight). */
  canPresent(surface: MountedSurface): boolean {
    if (surface.disposed) return false
    const { root } = this.#callbacks.placementOf(surface.key)
    if (!root) return true
    return surface.canvas.ownerDocument === root.ownerDocument || this.#pending.has(surface.key)
  }

  /**
   * Separates every old `<canvas>` from `surfaceHost`, adopts `container` into `targetDoc`,
   * rebinds all live surfaces, and verifies every surface still belonging to `surfaceHost`.
   */
  async adoptRoot(
    container: HTMLElement,
    surfaceHost: HTMLElement,
    targetDoc: Document,
    rootKey: string,
    mountedInRoot: (root: HTMLElement) => MountedSurface[],
    hasSurface: (key: string) => boolean,
  ): Promise<boolean> {
    if (this.#callbacks.isDisposed() || !this.#callbacks.isDocumentLive(targetDoc)) return false
    const mounted = mountedInRoot(surfaceHost)
    const hadRoot = mounted.some((surface) => surface.key === rootKey)
    if (container.ownerDocument !== targetDoc) {
      detachRootCanvases(surfaceHost, mounted, this)
      adoptElement(targetDoc, container)
    }
    if (mounted.length === 0) return true
    await Promise.all(mounted.map((surface) => this.rebind(surface, targetDoc)))
    return this.#verifyAdoptedRoot(
      container,
      surfaceHost,
      targetDoc,
      rootKey,
      hadRoot,
      mountedInRoot,
      hasSurface,
    )
  }

  /**
   * Rebinds `mounted` to a fresh `targetDoc`-local `<canvas>`, coalescing concurrent requests for
   * the same target document and pipelining newer targets over the Display Worker's FIFO port.
   */
  rebind(mounted: MountedSurface, targetDoc: Document): Promise<boolean> {
    if (mounted.disposed || this.#callbacks.isDisposed()) return Promise.resolve(false)
    if (!this.#callbacks.isDocumentLive(targetDoc)) return Promise.resolve(false)
    const pending = this.#pending.get(mounted.key)
    if (pending?.targetDoc === targetDoc) return pending.promise
    if (!pending && mounted.canvas.ownerDocument === targetDoc) {
      this.#failed.delete(mounted.key)
      placeCanvas(mounted.canvas, this.#callbacks.placementOf(mounted.key))
      return Promise.resolve(true)
    }
    const seq = ++this.#nextSeq
    const fresh = createSurfaceCanvas(targetDoc, mounted.surfaceId)
    const operation = this.#invokeRebind(mounted, fresh)
    const promise = this.#settleRebind(mounted, fresh, targetDoc, seq, operation)
    this.#pending.set(mounted.key, { seq, targetDoc, promise })
    return promise
  }

  #queueRecovery(
    key: string,
    seen: Set<string>,
    surfaceOf: (key: string) => MountedSurface | undefined,
    out: Promise<boolean>[],
  ): void {
    if (seen.has(key)) return
    seen.add(key)
    const mounted = surfaceOf(key)
    if (!mounted || mounted.disposed) return
    const recovery = this.recover(mounted, this.#callbacks.placementOf(key))
    if (recovery) out.push(recovery)
  }

  async #verifyAdoptedRoot(
    container: HTMLElement,
    surfaceHost: HTMLElement,
    targetDoc: Document,
    rootKey: string,
    hadRoot: boolean,
    mountedInRoot: (root: HTMLElement) => MountedSurface[],
    hasSurface: (key: string) => boolean,
  ): Promise<boolean> {
    if (!this.#isAdoptedTargetLive(container, targetDoc, rootKey, hadRoot, hasSurface)) {
      return false
    }
    const late = mountedInRoot(surfaceHost).filter(
      (surface) => surface.canvas.ownerDocument !== targetDoc && this.#pending.has(surface.key),
    )
    if (late.length > 0) {
      await Promise.all(late.map((surface) => this.rebind(surface, targetDoc)))
      if (!this.#isAdoptedTargetLive(container, targetDoc, rootKey, hadRoot, hasSurface)) {
        return false
      }
    }
    return mountedInRoot(surfaceHost).every((surface) => surface.canvas.ownerDocument === targetDoc)
  }

  #isAdoptedTargetLive(
    container: HTMLElement,
    targetDoc: Document,
    rootKey: string,
    hadRoot: boolean,
    hasSurface: (key: string) => boolean,
  ): boolean {
    if (this.#callbacks.isDisposed() || !this.#callbacks.isDocumentLive(targetDoc)) return false
    if (container.ownerDocument !== targetDoc) return false
    return !hadRoot || hasSurface(rootKey)
  }

  #invokeRebind(
    mounted: MountedSurface,
    fresh: HTMLCanvasElement,
  ): Promise<DisplayHostSinkRebindResult> {
    try {
      return mounted.displaySurface.rebindSink(fresh)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  async #settleRebind(
    mounted: MountedSurface,
    fresh: HTMLCanvasElement,
    targetDoc: Document,
    seq: number,
    operation: Promise<DisplayHostSinkRebindResult>,
  ): Promise<boolean> {
    let result: DisplayHostSinkRebindResult
    try {
      result = await operation
    } catch (error) {
      this.#handleFailure(mounted, fresh, targetDoc, seq, error)
      return false
    }
    return this.#handleSuccess(mounted, fresh, targetDoc, seq, result)
  }

  #handleSuccess(
    mounted: MountedSurface,
    fresh: HTMLCanvasElement,
    targetDoc: Document,
    seq: number,
    result: DisplayHostSinkRebindResult,
  ): boolean {
    const isLatest = this.#clearIfLatest(mounted.key, seq)
    if (mounted.disposed || this.#callbacks.isDisposed()) {
      this.detach(fresh)
      return false
    }
    const previous = mounted.canvas
    mounted.canvas = fresh
    if (previous !== fresh) this.detach(previous)
    if (result.retainedLost) this.#callbacks.requestFullRefresh(mounted)
    if (!isLatest) return false
    this.#failed.delete(mounted.key)
    this.#applyCurrentPlacement(mounted, targetDoc)
    return true
  }

  #handleFailure(
    mounted: MountedSurface,
    fresh: HTMLCanvasElement,
    targetDoc: Document,
    seq: number,
    error: unknown,
  ): void {
    const isLatest = this.#clearIfLatest(mounted.key, seq)
    this.detach(fresh)
    if (!isLatest || mounted.disposed || this.#callbacks.isDisposed()) return
    if (!this.#callbacks.isDocumentLive(targetDoc)) return
    this.#failed.add(mounted.key)
    this.#callbacks.requestFullRefresh(mounted)
    this.#callbacks.onError?.(error instanceof Error ? error.message : String(error))
  }

  #applyCurrentPlacement(mounted: MountedSurface, targetDoc: Document): void {
    const placement = this.#callbacks.placementOf(mounted.key)
    const { root } = placement
    if (!root) {
      this.detach(mounted.canvas)
      return
    }
    const rootDoc = root.ownerDocument
    if (rootDoc === targetDoc && this.#callbacks.isDocumentLive(rootDoc)) {
      placeCanvas(mounted.canvas, placement)
      return
    }
    this.detach(mounted.canvas)
    if (rootDoc !== targetDoc && this.#callbacks.isDocumentLive(rootDoc)) {
      void this.rebind(mounted, rootDoc)
    }
  }

  #clearIfLatest(key: string, seq: number): boolean {
    const pending = this.#pending.get(key)
    if (pending?.seq !== seq) return false
    this.#pending.delete(key)
    return true
  }
}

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

export interface HostKeyboardCallbacks {
  readonly platform?: Platform
  readonly wayland: Pick<WaylandRuntimePort, 'createKeymap'>
  readonly userInput: InputLine
  readonly takesText: () => boolean
  readonly imeTakesKey: (event: KeyboardEvent) => boolean
  readonly noteKeyForwarded: () => void
  readonly onEscape: (connectionGen: number) => void
  readonly liveFocusedWindow: () => MountedWindow | null
  readonly isDisposed: () => boolean
  readonly onError?: (message: string) => void
}

/**
 * Owns browser-to-Wayland keyboard translation, keymap uploads, paste-key deferral, and held-key
 * release for `CompositorHost`.
 */
export class HostKeyboard {
  readonly #tracker: KeyboardStateTracker
  readonly #callbacks: HostKeyboardCallbacks
  /** The version of the layout that apps have, or get once its file is made. */
  #sentLayout: number | null = null
  #pendingPasteKey: PendingPasteKey | null = null

  constructor(callbacks: HostKeyboardCallbacks) {
    this.#callbacks = callbacks
    this.#tracker = new KeyboardStateTracker({
      isMac: (callbacks.platform ?? detectPlatform()) === 'mac',
      takesText: callbacks.takesText,
    })
  }

  get heldKeycodes(): number[] {
    return this.#tracker.heldKeycodes
  }

  handleKeyDown(win: MountedWindow, event: KeyboardEvent): KeyForwardResultValue {
    if (event.isComposing || event.key === PROCESS_KEY || this.#callbacks.imeTakesKey(event)) {
      return KeyForwardResult.Ignored
    }
    if (event.key === ESCAPE_KEY) this.#callbacks.onEscape(win.connectionGen)
    const result = this.#tracker.onKeyDown(event)
    if (!result) {
      if (mapKeyboardCodeToEvdev(event.code) === null) return KeyForwardResult.Ignored
      this.#callbacks.noteKeyForwarded()
      return this.#isBrowserShortcut(event)
        ? KeyForwardResult.KeepDefault
        : KeyForwardResult.Consumed
    }
    this.#callbacks.noteKeyForwarded()
    this.flushPendingPasteKey()
    if (this.#tracker.layout.version !== this.#sentLayout) this.sendKeymap()
    const timeMs = Math.round(event.timeStamp)
    if (this.#isPaste(event)) {
      this.#pendingPasteKey = {
        window: win,
        timeMs,
        evdev: result.evdev,
        depressed: result.masks.depressed,
        latched: result.masks.latched,
        locked: result.masks.locked,
        group: result.masks.group,
        timer: setTimeout(() => this.flushPendingPasteKey(), 0),
      }
      return KeyForwardResult.KeepDefault
    }
    this.#postKeyPress(win, timeMs, result.evdev, result.masks)
    return this.#isBrowserShortcut(event) ? KeyForwardResult.KeepDefault : KeyForwardResult.Consumed
  }

  handleKeyUp(win: MountedWindow, event: KeyboardEvent): boolean {
    const result = this.#tracker.onKeyUp(event)
    if (!result) return false
    this.flushPendingPasteKey()
    const target = inputTarget(win)
    this.#callbacks.userInput.post({
      type: WorkerInType.KeyboardKey,
      ...target,
      timeMs: Math.round(event.timeStamp),
      key: result.evdev,
      state: WlKeyboardKeyState.Released,
    })
    this.#callbacks.userInput.post({
      type: WorkerInType.KeyboardModifiers,
      ...target,
      depressed: result.masks.depressed,
      latched: result.masks.latched,
      locked: result.masks.locked,
      group: result.masks.group,
    })
    return true
  }

  /** Tells apps what the keyboard types, ahead of everything that is posted after this. */
  sendKeymap(): void {
    const { layout } = this.#tracker
    const { version } = layout
    this.#sentLayout = version
    const bytes = xkbKeymapBytes(layout)
    const { byteLength: size } = bytes
    const making = this.#callbacks.wayland.createKeymap(bytes).then(
      (handle) => ({ type: WorkerInType.Keymap, handle, size }),
      (error: unknown) => {
        // The next press tries again, unless a later keymap is already on its way.
        if (this.#sentLayout === version) this.#sentLayout = null
        if (!this.#callbacks.isDisposed()) {
          this.#callbacks.onError?.(`Apps got no keyboard layout: ${String(error)}`)
        }
        return null
      },
    )
    this.#callbacks.userInput.postWhenMade(making)
  }

  flushPendingPasteKey(): void {
    const pending = this.#pendingPasteKey
    if (!pending) return
    clearTimeout(pending.timer)
    this.#pendingPasteKey = null
    if (this.#callbacks.liveFocusedWindow() !== pending.window) return
    this.#postKeyPress(pending.window, pending.timeMs, pending.evdev, pending)
  }

  releaseAll(win: MountedWindow | null): void {
    const pending = this.#pendingPasteKey?.evdev
    this.clearPendingPasteKey()
    if (win) this.#releaseHeldKeysOn(win, pending)
  }

  clearPendingPasteKey(): void {
    if (!this.#pendingPasteKey) return
    clearTimeout(this.#pendingPasteKey.timer)
    this.#pendingPasteKey = null
  }

  /** Control or Meta with a letter that the browser acts on itself. */
  #isBrowserShortcut(event: KeyboardEvent): boolean {
    if (!event.ctrlKey && !event.metaKey) return false
    const letter = this.#tracker.shortcutCharacter(event)
    return letter !== null && BROWSER_SHORTCUT_LETTERS.has(letter)
  }

  #isPaste(event: KeyboardEvent): boolean {
    if (event.altKey || !this.#isBrowserShortcut(event)) return false
    return this.#tracker.shortcutCharacter(event) === PASTE_LETTER
  }

  #postKeyPress(
    win: MountedWindow,
    timeMs: number,
    evdev: number,
    masks: { depressed: number; latched: number; locked: number; group: number },
  ): void {
    const target = inputTarget(win)
    this.#callbacks.userInput.post({
      type: WorkerInType.KeyboardModifiers,
      ...target,
      depressed: masks.depressed,
      latched: masks.latched,
      locked: masks.locked,
      group: masks.group,
    })
    this.#callbacks.userInput.post({
      type: WorkerInType.KeyboardKey,
      ...target,
      timeMs,
      key: evdev,
      state: WlKeyboardKeyState.Pressed,
    })
  }

  #releaseHeldKeysOn(win: MountedWindow, unsent?: number): void {
    const target = inputTarget(win)
    const { releasedKeycodes } = this.#tracker.releaseAll()
    let sent = false
    for (const key of releasedKeycodes) {
      if (key === unsent) continue
      sent = true
      this.#callbacks.userInput.post({
        type: WorkerInType.KeyboardKey,
        ...target,
        timeMs: Math.round(performance.now()),
        key,
        state: WlKeyboardKeyState.Released,
      })
    }
    if (!sent) return
    this.#callbacks.userInput.post({
      type: WorkerInType.KeyboardModifiers,
      ...target,
      depressed: 0,
      latched: 0,
      locked: 0,
      group: 0,
    })
  }
}
