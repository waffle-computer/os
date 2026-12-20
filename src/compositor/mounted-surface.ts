import type { Platform } from '@shaulavo/hotkeys'
import type {
  DisplayFormatValue,
  DisplayHostShmFrame,
  DisplayHostSurface,
  WaylandRuntimePort,
} from '../session/wayland'
import {
  LayerKind,
  type ConfigureSerial,
  type LayerEntry,
  type ResizeEdgeValue,
  type Size,
  type WindowPlace,
  type WindowStateSet,
  type WmCommand,
} from '../wm'
import type { MountedPopup } from './popup-layer'
import type { OutputConfig, Rect, ToplevelStateSnapshot } from './ports'
import type { CommitFrameValue, FittedRoot, Placement } from './surface-tree'
import { surfaceKey } from './surface-turns'
import type {
  InputTarget,
  SurfaceCommitPayload,
  WorkerInMessage,
  WorkerOutMessage,
  WorkerOutType,
} from './worker-protocol'

const FULL_REFRESH_CODE = 'full-refresh-required'
/** Of computed styles. */
const VISIBLE = 'visible'

/** A client surface on the page. */
export interface MountedSurface {
  readonly key: string
  readonly connectionGen: number
  readonly surfaceId: number
  readonly surfaceIncarnation: number
  readonly canvas: HTMLCanvasElement
  readonly displaySurface: DisplayHostSurface
  /** Set before its display surface is disposed, which cancels its presents in flight. */
  disposed: boolean
}

export interface PendingPasteKey {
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
