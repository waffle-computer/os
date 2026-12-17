import { NO_CONFIGURE, type ConfigureSerial } from '../wm/contract'
import type { Rect, SubsurfaceSnapshot, SurfaceCommitEvent, ViewportSnapshot } from './ports'
import {
  WlDisplayError,
  WlSubcompositorError,
  WlSubsurfaceError,
  WlSurfaceError,
  WpViewportError,
  WpViewporterError,
} from './protocol/enums'
import type { ShmBuffer, ShmManager } from './shm'
import { BufferKind, type WebGpuBuffer, type WebGpuManager } from './webgpu'
import { fixedToFloat, ProtocolError } from './wire'

export type SurfaceBuffer = ShmBuffer | WebGpuBuffer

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
  committed: ViewportSnapshot | null
}

export interface SubsurfaceState {
  readonly id: number
  readonly surface: SurfaceState
  readonly parent: SurfaceState
  destroyed: boolean
  synchronized: boolean
  pendingX: number
  pendingY: number
  x: number
  y: number
  cachedState: PendingSurfaceState | null
}

export interface PendingSurfaceState {
  attachChanged: boolean
  pendingBuffer: SurfaceBuffer | null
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
}

function emptyPendingState(): PendingSurfaceState {
  return {
    attachChanged: false,
    pendingBuffer: null,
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
  }
}

export interface SurfaceState {
  readonly id: number
  /** Names the surface to the host; see `renewIncarnations`. */
  incarnation: number
  destroyed: boolean
  role: SurfaceRoleValue | null
  roleObjectId: number | null
  resizeGeneration: number
  configuredSize: { width: number; height: number } | null
  publishingCallbacks: number
  commitSeq: number
  pending: PendingSurfaceState
  committedBufferReleased: boolean
  committedBuffer: SurfaceBuffer | null
  committedScale: number
  committedTransform: number
  committedOpaqueRegion: Rect[] | null
  committedInputRegion: Rect[] | null
  committedFrameCallbacks: number[]
  committedViewport: ViewportSnapshot | null
  viewport: ViewportState | null
  fractionalScaleId: number | null
  subsurface: SubsurfaceState | null
  subsurfacesBelow: SubsurfaceState[]
  subsurfacesAbove: SubsurfaceState[]
  pendingBelow: SubsurfaceState[] | null
  pendingAbove: SubsurfaceState[] | null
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
    committedBufferReleased: false,
    committedScale: 1,
    committedTransform: 0,
    committedOpaqueRegion: null,
    committedInputRegion: null,
    committedFrameCallbacks: [],
    committedViewport: null,
    viewport: null,
    fractionalScaleId: null,
    subsurface: null,
    subsurfacesBelow: [],
    subsurfacesAbove: [],
    pendingBelow: null,
    pendingAbove: null,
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

export function isEffectivelySynchronized(surface: SurfaceState): boolean {
  let cursor: SurfaceState | null = surface
  while (cursor && cursor.subsurface && !cursor.subsurface.destroyed) {
    if (cursor.subsurface.synchronized) return true
    cursor = cursor.subsurface.parent
  }
  return false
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

export function queueSurfaceFrameCallback(
  surface: SurfaceState,
  callbackId: number,
  maxCallbacks: number,
): void {
  const total =
    surface.pending.frameCallbacks.length +
    surface.committedFrameCallbacks.length +
    surface.publishingCallbacks +
    (surface.subsurface?.cachedState?.frameCallbacks.length ?? 0)
  if (total >= maxCallbacks) {
    throw new ProtocolError(
      surface.id,
      WlDisplayError.NoMemory,
      `frame callback quota ${maxCallbacks} exceeded`,
    )
  }
  surface.pending.frameCallbacks.push(callbackId)
}

export function createSubsurface(
  subsurfaceId: number,
  surface: SurfaceState,
  parent: SurfaceState,
  subcompositorId: number,
): SubsurfaceState {
  if (surface === parent || isAncestorOf(surface, parent)) {
    throw new ProtocolError(
      subcompositorId,
      WlSubcompositorError.BadSurface,
      'subsurface cannot be its own ancestor',
    )
  }
  assignSurfaceRole(
    surface,
    SurfaceRole.Subsurface,
    subsurfaceId,
    subcompositorId,
    WlSubcompositorError.BadSurface,
  )
  const sub: SubsurfaceState = {
    id: subsurfaceId,
    surface,
    parent,
    destroyed: false,
    synchronized: true,
    pendingX: 0,
    pendingY: 0,
    x: 0,
    y: 0,
    cachedState: null,
  }
  surface.subsurface = sub
  const above = ensurePendingList(parent, true)
  above.push(sub)
  return sub
}

function isAncestorOf(candidate: SurfaceState, descendant: SurfaceState): boolean {
  let cursor = descendant.subsurface?.parent ?? null
  while (cursor) {
    if (cursor === candidate) return true
    cursor = cursor.subsurface?.parent ?? null
  }
  return false
}

function ensurePendingList(parent: SurfaceState, above: boolean): SubsurfaceState[] {
  if (above) {
    parent.pendingAbove ??= parent.subsurfacesAbove.slice()
    return parent.pendingAbove
  }
  parent.pendingBelow ??= parent.subsurfacesBelow.slice()
  return parent.pendingBelow
}

function removeFromList(list: SubsurfaceState[], target: SubsurfaceState): void {
  const idx = list.indexOf(target)
  if (idx >= 0) list.splice(idx, 1)
}

export function reorderSubsurface(
  sub: SubsurfaceState,
  sibling: SurfaceState,
  placeAbove: boolean,
): void {
  const parent = sub.parent
  const pendingBelow = ensurePendingList(parent, false)
  const pendingAbove = ensurePendingList(parent, true)
  if (sibling === parent) {
    removeFromList(pendingBelow, sub)
    removeFromList(pendingAbove, sub)
    if (placeAbove) {
      pendingAbove.unshift(sub)
      return
    }
    pendingBelow.push(sub)
    return
  }
  const siblingSub = sibling.subsurface
  if (!siblingSub || siblingSub.parent !== parent || siblingSub === sub) {
    throw new ProtocolError(
      sub.id,
      WlSubsurfaceError.BadSurface,
      `surface ${sibling.id} is not a valid sibling of subsurface ${sub.id}`,
    )
  }
  removeFromList(pendingBelow, sub)
  removeFromList(pendingAbove, sub)
  const inAbove = pendingAbove.indexOf(siblingSub)
  if (inAbove >= 0) {
    pendingAbove.splice(placeAbove ? inAbove + 1 : inAbove, 0, sub)
    return
  }
  const inBelow = pendingBelow.indexOf(siblingSub)
  if (inBelow >= 0) {
    pendingBelow.splice(placeAbove ? inBelow + 1 : inBelow, 0, sub)
    return
  }
  throw new ProtocolError(sub.id, WlSubsurfaceError.BadSurface, 'sibling not attached to parent')
}

export function destroySubsurface(sub: SubsurfaceState): void {
  if (sub.destroyed) return
  sub.destroyed = true
  sub.surface.subsurface = null
  clearSurfaceRoleObject(sub.surface, sub.id)
  removeFromList(sub.parent.subsurfacesBelow, sub)
  removeFromList(sub.parent.subsurfacesAbove, sub)
  if (sub.parent.pendingBelow) removeFromList(sub.parent.pendingBelow, sub)
  if (sub.parent.pendingAbove) removeFromList(sub.parent.pendingAbove, sub)
  sub.cachedState = null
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
    committed: null,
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

export function mergePendingIntoCached(
  target: PendingSurfaceState,
  incoming: PendingSurfaceState,
): void {
  if (incoming.attachChanged) {
    target.attachChanged = true
    target.pendingBuffer = incoming.pendingBuffer
  }
  target.offsetX += incoming.offsetX
  target.offsetY += incoming.offsetY
  for (const rect of incoming.surfaceDamage) target.surfaceDamage.push(rect)
  for (const rect of incoming.bufferDamage) target.bufferDamage.push(rect)
  for (const cb of incoming.frameCallbacks) target.frameCallbacks.push(cb)
  if (incoming.opaqueRegionChanged) {
    target.opaqueRegionChanged = true
    target.opaqueRegion = incoming.opaqueRegion
  }
  if (incoming.inputRegionChanged) {
    target.inputRegionChanged = true
    target.inputRegion = incoming.inputRegion
  }
  if (incoming.bufferScale !== null) target.bufferScale = incoming.bufferScale
  if (incoming.bufferTransform !== null) target.bufferTransform = incoming.bufferTransform
}

function takePendingState(surface: SurfaceState): PendingSurfaceState {
  const pending = surface.pending
  surface.pending = emptyPendingState()
  return pending
}

/** A commit of any surface. The caller fills in what only an `xdg_surface` knows. */
export interface AppliedCommit extends SurfaceCommitEvent {
  windowGeometry: Rect | null
  answers: ConfigureSerial
}

function applyStateToSurface(
  connectionGen: number,
  surface: SurfaceState,
  pending: PendingSurfaceState,
  shm: ShmManager,
  webGpu: WebGpuManager,
): AppliedCommit {
  const stackChanged = surface.pendingBelow !== null || surface.pendingAbove !== null
  if (surface.pendingBelow !== null) {
    surface.subsurfacesBelow = surface.pendingBelow
    surface.pendingBelow = null
  }
  if (surface.pendingAbove !== null) {
    surface.subsurfacesAbove = surface.pendingAbove
    surface.pendingAbove = null
  }
  for (const child of surface.subsurfacesBelow) {
    child.x = child.pendingX
    child.y = child.pendingY
  }
  for (const child of surface.subsurfacesAbove) {
    child.x = child.pendingX
    child.y = child.pendingY
  }

  const prevBuffer = surface.committedBuffer
  const prevReleased = surface.committedBufferReleased
  if (pending.attachChanged) {
    const nextBuffer = pending.pendingBuffer
    if (nextBuffer?.kind === BufferKind.Shm) shm.acquireBuffer(nextBuffer)
    surface.committedBuffer = nextBuffer
    surface.committedBufferReleased = false
    if (prevBuffer?.kind === BufferKind.Shm && !prevReleased) shm.releaseBuffer(prevBuffer)
  }
  if (pending.bufferScale !== null) surface.committedScale = pending.bufferScale
  if (pending.bufferTransform !== null) surface.committedTransform = pending.bufferTransform
  if (pending.opaqueRegionChanged) surface.committedOpaqueRegion = pending.opaqueRegion
  if (pending.inputRegionChanged) surface.committedInputRegion = pending.inputRegion
  for (const cb of pending.frameCallbacks) surface.committedFrameCallbacks.push(cb)

  let viewport: ViewportSnapshot | null = null
  if (surface.viewport && !surface.viewport.destroyed) {
    viewport = {
      srcX: surface.viewport.pendingSrcX,
      srcY: surface.viewport.pendingSrcY,
      srcWidth: surface.viewport.pendingSrcWidth,
      srcHeight: surface.viewport.pendingSrcHeight,
      dstWidth: surface.viewport.pendingDstWidth,
      dstHeight: surface.viewport.pendingDstHeight,
    }
    surface.viewport.committed = viewport
  }
  surface.committedViewport = viewport

  surface.commitSeq++
  const toSubSnap = (sub: SubsurfaceState): SubsurfaceSnapshot => ({
    surfaceId: sub.surface.id,
    incarnation: sub.surface.incarnation,
    x: sub.x,
    y: sub.y,
    synchronized: sub.synchronized,
  })
  const committed = surface.committedBuffer
  if (committed?.kind === BufferKind.WebGpu) webGpu.commitBuffer(committed, pending.attachChanged)
  const shmSnap = committed?.kind === BufferKind.Shm ? shm.snapshotBuffer(committed) : null
  const webGpuSnap = committed?.kind === BufferKind.WebGpu ? webGpu.snapshotBuffer(committed) : null
  return {
    connectionGen,
    surfaceId: surface.id,
    surfaceIncarnation: surface.incarnation,
    commitSeq: surface.commitSeq,
    buffer: shmSnap,
    webGpuBuffer: webGpuSnap,
    bufferChanged: pending.attachChanged,
    bufferNeedsRead: surface.committedBuffer !== null && !surface.committedBufferReleased,
    surfaceDamage: pending.surfaceDamage,
    bufferDamage: pending.bufferDamage,
    bufferScale: surface.committedScale,
    bufferTransform: surface.committedTransform,
    offsetX: pending.offsetX,
    offsetY: pending.offsetY,
    opaqueRegion: surface.committedOpaqueRegion,
    inputRegion: surface.committedInputRegion,
    viewport,
    windowGeometry: null,
    answers: NO_CONFIGURE,
    subsurfacesBelow: surface.subsurfacesBelow.map(toSubSnap),
    subsurfacesAbove: surface.subsurfacesAbove.map(toSubSnap),
    stackChanged,
    hasFrameCallbacks: surface.committedFrameCallbacks.length > 0,
  }
}

export function commitSurfaceTree(
  connectionGen: number,
  surface: SurfaceState,
  shm: ShmManager,
  webGpu: WebGpuManager,
): AppliedCommit[] {
  const pending = takePendingState(surface)
  if (isEffectivelySynchronized(surface) && surface.subsurface) {
    if (surface.subsurface.cachedState === null) {
      surface.subsurface.cachedState = pending
    } else {
      const cached = surface.subsurface.cachedState.pendingBuffer
      if (
        pending.attachChanged &&
        cached?.kind === BufferKind.WebGpu &&
        cached !== pending.pendingBuffer
      )
        webGpu.replaceAttachment(cached)
      mergePendingIntoCached(surface.subsurface.cachedState, pending)
    }
    return []
  }

  const events: AppliedCommit[] = []
  events.push(applyStateToSurface(connectionGen, surface, pending, shm, webGpu))
  applyCachedChildren(connectionGen, surface, shm, webGpu, events)
  return events
}

function applyCachedChildren(
  connectionGen: number,
  parent: SurfaceState,
  shm: ShmManager,
  webGpu: WebGpuManager,
  out: AppliedCommit[],
): void {
  const children = parent.subsurfacesBelow.concat(parent.subsurfacesAbove)
  for (const child of children) {
    if (child.destroyed || !child.synchronized) continue
    const cached = child.cachedState
    if (cached !== null) {
      child.cachedState = null
      out.push(applyStateToSurface(connectionGen, child.surface, cached, shm, webGpu))
    }
    applyCachedChildren(connectionGen, child.surface, shm, webGpu, out)
  }
}

/**
 * Gives a window's surfaces new identities once the host has dropped the window. Commits still
 * being read then name surfaces the host no longer has, so they cannot draw in the window the
 * client opens next on the same objects.
 */
export function renewIncarnations(surface: SurfaceState, next: () => number): void {
  surface.incarnation = next()
  for (const sub of surface.subsurfacesBelow.concat(surface.subsurfacesAbove)) {
    renewIncarnations(sub.surface, next)
  }
}

export function releaseSurfaceBuffers(
  surface: SurfaceState,
  shm: ShmManager,
  webGpu: WebGpuManager,
): void {
  if (surface.committedBuffer) {
    const buf = surface.committedBuffer
    const alreadyReleased = surface.committedBufferReleased
    surface.committedBuffer = null
    surface.committedBufferReleased = false
    if (buf.kind === BufferKind.Shm && !alreadyReleased) shm.releaseBuffer(buf)
  }
  if (surface.pending.pendingBuffer?.kind === BufferKind.WebGpu) {
    webGpu.abandonPendingBuffer(surface.pending.pendingBuffer)
  }
  surface.pending.pendingBuffer = null
  surface.pending.attachChanged = false
  if (surface.subsurface?.cachedState) {
    if (surface.subsurface.cachedState.pendingBuffer?.kind === BufferKind.WebGpu) {
      webGpu.abandonPendingBuffer(surface.subsurface.cachedState.pendingBuffer)
    }
    surface.subsurface.cachedState.pendingBuffer = null
  }
}
