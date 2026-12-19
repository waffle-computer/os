import type { Size } from '../wm/engine/geometry'
import type { Rect, ViewportSnapshot } from './ports'
import { WlSurfaceError, WpViewportError, WpViewporterError } from './protocol/enums'
import type { ShmBuffer } from './shm'
import { BufferKind, type WebGpuBuffer, type WebGpuManager } from './webgpu'
import { fixedToFloat, ProtocolError } from './wire'

export type SurfaceBuffer = ShmBuffer | WebGpuBuffer

/** How far the pixels of a held buffer have got. */
export const HoldStage = {
  /** Nothing reads them, because the surface has no role that shows them yet. */
  Unread: 'unread',
  /** The page gets them, once it can take another frame. */
  Reading: 'reading',
  /** The surface has got another buffer since, which may have kept the page from getting them. */
  Replaced: 'replaced',
  /** Nobody needs them in the buffer any more. */
  Ended: 'ended',
} as const

/**
 * What keeps a committed SHM buffer from its client until the pixels are read or the surface gets
 * another buffer. Each commit of a buffer has its own hold. Ids would not do to tell them apart: a
 * client may commit the same buffer again, or use the id of a surface or a buffer for a new one.
 */
export interface BufferHold {
  readonly buffer: ShmBuffer
  stage: (typeof HoldStage)[keyof typeof HoldStage]
}

export const SurfaceRole = {
  Toplevel: 'xdg_toplevel',
  Popup: 'xdg_popup',
  Subsurface: 'wl_subsurface',
  Cursor: 'wl_pointer_cursor',
  DragIcon: 'wl_data_device_drag_icon',
} as const

export type SurfaceRoleValue = (typeof SurfaceRole)[keyof typeof SurfaceRole]

export interface RegionState {
  readonly id: number
  rects: Rect[]
}

export interface ViewportState {
  readonly id: number
  readonly surface: SurfaceState
  destroyed: boolean
  pendingSrcX: number
  pendingSrcY: number
  pendingSrcWidth: number
  pendingSrcHeight: number
  pendingDstWidth: number
  pendingDstHeight: number
}

export interface SubsurfaceState {
  readonly id: number
  /** Names this subsurface to the page; see `SubsurfaceLink`. */
  readonly link: number
  readonly surface: SurfaceState
  readonly parent: SurfaceState
  destroyed: boolean
  synchronized: boolean
  /** What the surface committed while it has to wait for its parent. */
  waiting: ContentUpdate | null
}

/** A subsurface at its place in its parent. */
export interface PlacedSubsurface {
  readonly sub: SubsurfaceState
  readonly x: number
  readonly y: number
}

/** A surface's subsurfaces, each list from the bottom to the top. Replaced, never changed. */
export interface SubsurfaceStack {
  readonly below: readonly PlacedSubsurface[]
  readonly above: readonly PlacedSubsurface[]
}

export const EMPTY_STACK: SubsurfaceStack = { below: [], above: [] }

/** One commit: the state of its surface, and the updates of the subsurfaces that waited for it. */
export interface ContentUpdate {
  readonly surface: SurfaceState
  readonly state: PendingSurfaceState
  /** What it takes along from its subsurfaces, if it has any. */
  children: Map<SurfaceState, ContentUpdate> | null
}

export interface PendingSurfaceState {
  attachChanged: boolean
  pendingBuffer: SurfaceBuffer | null
  /** The size of its WebGPU frame, if the binding ended before the commit applied. */
  lostFrame: Size | null
  offsetX: number
  offsetY: number
  surfaceDamage: Rect[]
  bufferDamage: Rect[]
  frameCallbacks: number[]
  opaqueRegionChanged: boolean
  opaqueRegion: Rect[] | null
  inputRegionChanged: boolean
  inputRegion: Rect[] | null
  bufferScale: number | null
  bufferTransform: number | null
  /** The `wp_viewport` at the time of the commit. */
  viewport: ViewportSnapshot | null
  /** Set when a subsurface was added, moved or reordered. */
  stack: SubsurfaceStack | null
}

export function emptyPendingState(): PendingSurfaceState {
  return {
    attachChanged: false,
    pendingBuffer: null,
    lostFrame: null,
    offsetX: 0,
    offsetY: 0,
    surfaceDamage: [],
    bufferDamage: [],
    frameCallbacks: [],
    opaqueRegionChanged: false,
    opaqueRegion: null,
    inputRegionChanged: false,
    inputRegion: null,
    bufferScale: null,
    bufferTransform: null,
    viewport: null,
    stack: null,
  }
}

export interface ConfiguredSize extends Size {
  /** The client has drawn since, at this size or at one of its own. */
  isAnswered: boolean
}

export interface SurfaceState {
  readonly id: number
  /** Names the surface to the host; see `WaylandConnection.retireSurface`. */
  incarnation: number
  destroyed: boolean
  role: SurfaceRoleValue | null
  roleObjectId: number | null
  resizeGeneration: number
  /** What the client last agreed to make its window. */
  configuredSize: ConfiguredSize | null
  publishingCallbacks: number
  commitSeq: number
  pending: PendingSurfaceState
  committedBuffer: SurfaceBuffer | null
  /**
   * The size of the last frame that the client committed, or `null` without one, or once its
   * window or popup is gone. A WebGPU frame that got lost counts too: to the client it shows, and
   * what the client says next is about that one.
   */
  drawnSize: Size | null
  /** On the committed buffer, if it is an SHM one. */
  hold: BufferHold | null
  /** On the buffers that go back to the client with the next frame that the page can take. */
  replacedHolds: BufferHold[]
  committedScale: number
  committedTransform: number
  committedOpaqueRegion: Rect[] | null
  committedInputRegion: Rect[] | null
  committedFrameCallbacks: number[]
  committedViewport: ViewportSnapshot | null
  viewport: ViewportState | null
  fractionalScaleId: number | null
  subsurface: SubsurfaceState | null
  committedStack: SubsurfaceStack
  /** What the client last asked for, which a synchronized surface may not have applied yet. */
  requestedStack: SubsurfaceStack
}

const MAX_BUFFER_TRANSFORM = 7

export function createSurfaceState(id: number, incarnation: number): SurfaceState {
  return {
    id,
    incarnation,
    destroyed: false,
    role: null,
    roleObjectId: null,
    resizeGeneration: 1,
    configuredSize: null,
    publishingCallbacks: 0,
    commitSeq: 0,
    pending: emptyPendingState(),
    committedBuffer: null,
    drawnSize: null,
    hold: null,
    replacedHolds: [],
    committedScale: 1,
    committedTransform: 0,
    committedOpaqueRegion: null,
    committedInputRegion: null,
    committedFrameCallbacks: [],
    committedViewport: null,
    viewport: null,
    fractionalScaleId: null,
    subsurface: null,
    committedStack: EMPTY_STACK,
    requestedStack: EMPTY_STACK,
  }
}

export function assignSurfaceRole(
  surface: SurfaceState,
  role: SurfaceRoleValue,
  roleObjectId: number,
  callerObjectId: number,
  errorCode: number,
): void {
  if (surface.role !== null && surface.role !== role) {
    throw new ProtocolError(
      callerObjectId,
      errorCode,
      `surface ${surface.id} already has role ${surface.role}, cannot assign ${role}`,
    )
  }
  if (surface.roleObjectId !== null && surface.roleObjectId !== roleObjectId) {
    throw new ProtocolError(
      callerObjectId,
      errorCode,
      `surface ${surface.id} already bound to role object ${surface.roleObjectId}`,
    )
  }
  surface.role = role
  surface.roleObjectId = roleObjectId
}

export function clearSurfaceRoleObject(surface: SurfaceState, roleObjectId: number): void {
  if (surface.roleObjectId === roleObjectId) {
    surface.roleObjectId = null
  }
}

export function attachBufferToSurface(
  surface: SurfaceState,
  buffer: SurfaceBuffer | null,
  dx: number,
  dy: number,
  surfaceVersion: number,
  webGpu: WebGpuManager,
): void {
  if (surfaceVersion >= 5 && (dx !== 0 || dy !== 0)) {
    throw new ProtocolError(
      surface.id,
      WlSurfaceError.InvalidOffset,
      'wl_surface.attach dx/dy must be 0 on version >= 5',
    )
  }
  if (buffer?.kind === BufferKind.WebGpu) webGpu.validateBufferForSurface(buffer, surface)
  const replaced = surface.pending.pendingBuffer
  if (replaced?.kind === BufferKind.WebGpu && replaced !== buffer)
    webGpu.replaceAttachment(replaced)
  surface.pending.attachChanged = true
  surface.pending.pendingBuffer = buffer
  if (dx !== 0 || dy !== 0) {
    surface.pending.offsetX += dx
    surface.pending.offsetY += dy
  }
}

export function setSurfaceOffset(surface: SurfaceState, dx: number, dy: number): void {
  surface.pending.offsetX += dx
  surface.pending.offsetY += dy
}

export function setSurfaceBufferScale(surface: SurfaceState, scale: number): void {
  if (scale <= 0) {
    throw new ProtocolError(
      surface.id,
      WlSurfaceError.InvalidScale,
      `invalid buffer scale ${scale}`,
    )
  }
  surface.pending.bufferScale = scale
}

export function setSurfaceBufferTransform(surface: SurfaceState, transform: number): void {
  if (transform < 0 || transform > MAX_BUFFER_TRANSFORM) {
    throw new ProtocolError(
      surface.id,
      WlSurfaceError.InvalidTransform,
      `invalid buffer transform ${transform}`,
    )
  }
  surface.pending.bufferTransform = transform
}

export function addSurfaceDamage(
  surface: SurfaceState,
  x: number,
  y: number,
  width: number,
  height: number,
  inBufferCoords: boolean,
): void {
  if (width <= 0 || height <= 0) return
  const target = inBufferCoords ? surface.pending.bufferDamage : surface.pending.surfaceDamage
  target.push({ x, y, width, height })
}

export function createViewport(
  viewportId: number,
  surface: SurfaceState,
  viewporterId: number,
): ViewportState {
  if (surface.viewport && !surface.viewport.destroyed) {
    throw new ProtocolError(
      viewporterId,
      WpViewporterError.ViewportExists,
      `surface ${surface.id} already has a wp_viewport`,
    )
  }
  const vp: ViewportState = {
    id: viewportId,
    surface,
    destroyed: false,
    pendingSrcX: -1,
    pendingSrcY: -1,
    pendingSrcWidth: -1,
    pendingSrcHeight: -1,
    pendingDstWidth: -1,
    pendingDstHeight: -1,
  }
  surface.viewport = vp
  return vp
}

export function setViewportSource(
  vp: ViewportState,
  rawX: number,
  rawY: number,
  rawWidth: number,
  rawHeight: number,
): void {
  const x = fixedToFloat(rawX)
  const y = fixedToFloat(rawY)
  const width = fixedToFloat(rawWidth)
  const height = fixedToFloat(rawHeight)
  const unset = x === -1 && y === -1 && width === -1 && height === -1
  if (!unset && (x < 0 || y < 0 || width <= 0 || height <= 0)) {
    throw new ProtocolError(vp.id, WpViewportError.BadValue, 'invalid wp_viewport source rect')
  }
  vp.pendingSrcX = x
  vp.pendingSrcY = y
  vp.pendingSrcWidth = width
  vp.pendingSrcHeight = height
}

export function setViewportDestination(vp: ViewportState, width: number, height: number): void {
  const unset = width === -1 && height === -1
  if (!unset && (width <= 0 || height <= 0)) {
    throw new ProtocolError(vp.id, WpViewportError.BadValue, 'invalid wp_viewport destination size')
  }
  vp.pendingDstWidth = width
  vp.pendingDstHeight = height
}

/** What the surface's `wp_viewport`, if it has one, asks of the next commit. */
export function requestedViewport(surface: SurfaceState): ViewportSnapshot | null {
  const vp = surface.viewport
  if (!vp || vp.destroyed) return null
  return {
    srcX: vp.pendingSrcX,
    srcY: vp.pendingSrcY,
    srcWidth: vp.pendingSrcWidth,
    srcHeight: vp.pendingSrcHeight,
    dstWidth: vp.pendingDstWidth,
    dstHeight: vp.pendingDstHeight,
  }
}
