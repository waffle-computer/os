import type { DisplayFormatValue, DisplayHostShmFrame } from '../../session/wayland'
import {
  LayerKind,
  WindowKind,
  WmCommandKind,
  type AddWindowCommand,
  type LayerEntry,
  type Size,
  type WindowStateSet,
} from '../../wm'
import type { ToplevelStateSnapshot } from '../ports'
import { surfaceKey } from '../surface-turns'
import type { InputTarget, SurfaceCommitPayload } from '../worker-protocol'

const FULL_REFRESH_CODE = 'full-refresh-required'
/** Of computed styles. */
const VISIBLE = 'visible'
const BYTES_PER_PIXEL = 4

export const FLEX_NO_SHRINK = '0'

export function isVisible(element: HTMLElement): boolean {
  return element.ownerDocument.defaultView?.getComputedStyle(element).visibility === VISIBLE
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
}: InputTarget): InputTarget {
  return { connectionGen, surfaceId, surfaceIncarnation }
}

export function keyOf(name: InputTarget): string {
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
      stride: payload.bufferWidth * BYTES_PER_PIXEL,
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

export interface WindowCommandTarget {
  readonly windowId: string
  readonly snapshot: ToplevelStateSnapshot
  readonly requested: WindowStateSet
  readonly stateReply: boolean
}

export function buildWindowCommand(
  win: WindowCommandTarget,
  parentId: string | null,
  restoreKey: string | null,
  committed: Size,
  focus: boolean,
  output?: string,
): AddWindowCommand {
  const snap = win.snapshot
  return {
    kind: WmCommandKind.AddWindow,
    id: win.windowId,
    windowKind: WindowKind.Wayland,
    ...(output === undefined ? {} : { output }),
    restoreKey,
    parentId,
    title: toplevelTitle(snap),
    appId: snap.appId,
    contentConstraints: snap,
    committed,
    requested: win.requested,
    stateReply: win.stateReply,
    focus,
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
