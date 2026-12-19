import { NO_CONFIGURE } from '../wm/contract'
import type { Size } from '../wm/engine/geometry'
import { EVERYTHING, geometriesCompatible, joinDamage, type BufferGeometry } from './damage'
import type { SubsurfaceSnapshot, SurfaceCommitEvent } from './ports'
import { WlDisplayError } from './protocol/enums'
import type { ShmManager } from './shm'
import { childrenOf, isEffectivelySynchronized, removeSubsurface } from './subsurfaces'
import {
  emptyPendingState,
  HoldStage,
  requestedViewport,
  SurfaceRole,
  type BufferHold,
  type ContentUpdate,
  type PendingSurfaceState,
  type PlacedSubsurface,
  type SubsurfaceState,
  type SurfaceBuffer,
  type SurfaceRoleValue,
  type SurfaceState,
} from './surface'
import { BufferKind, type WebGpuManager } from './webgpu'
import { ProtocolError } from './wire'

/** What a content update needs of its connection. */
export interface UpdateContext {
  readonly connectionGen: number
  readonly shm: ShmManager
  readonly webGpu: WebGpuManager
}

/** An applied commit. Its window's role object fills in what only that knows. */
export interface AppliedCommit extends SurfaceCommitEvent {
  windowGeometry: SurfaceCommitEvent['windowGeometry']
  answers: SurfaceCommitEvent['answers']
  popupGeometry: SurfaceCommitEvent['popupGeometry']
}

/**
 * What one update changed: its surface first, then every subsurface it took along. Each list
 * names a surface at most once, so a later update of the same surface needs a list of its own.
 */
export type AppliedUpdate = readonly AppliedCommit[]

/**
 * Takes an update before the next one applies. That may replace a buffer of this one, which the
 * client must not get back before it is read.
 */
export type ReportUpdate = (applied: AppliedUpdate) => void

/** Surfaces the page draws. Others keep their buffer, unread, until they get such a role. */
const DRAWN_ROLES: ReadonlySet<SurfaceRoleValue> = new Set([
  SurfaceRole.Toplevel,
  SurfaceRole.Popup,
  SurfaceRole.Subsurface,
])

/** `wl_surface.commit`. A synchronized surface waits for its parent, so it changes nothing yet. */
export function commitSurfaceTree(ctx: UpdateContext, surface: SurfaceState): AppliedUpdate {
  const update = takeUpdate(ctx, surface)
  const sub = surface.subsurface
  if (!sub || !isEffectivelySynchronized(surface)) return applyUpdate(ctx, update)
  if (sub.waiting) mergeUpdate(ctx, sub.waiting, update)
  else sub.waiting = update
  return []
}

/** Holds the buffer and takes along what the subsurfaces have waiting at this moment. */
function takeUpdate({ shm }: UpdateContext, surface: SurfaceState): ContentUpdate {
  const state = surface.pending
  surface.pending = emptyPendingState()
  state.viewport = requestedViewport(surface)
  if (state.pendingBuffer?.kind === BufferKind.Shm) shm.acquireBuffer(state.pendingBuffer)
  return { surface, state, children: takeWaiting(surface) }
}

function takeWaiting(surface: SurfaceState): Map<SurfaceState, ContentUpdate> | null {
  const { below, above } = surface.requestedStack
  if (below.length + above.length === 0) return null
  const taken = new Map<SurfaceState, ContentUpdate>()
  for (const child of childrenOf(surface)) {
    if (child.waiting) taken.set(child.surface, child.waiting)
    child.waiting = null
  }
  return taken
}

/** Folds a newer update of the same surface into one that still waits. */
function mergeUpdate(ctx: UpdateContext, waiting: ContentUpdate, newer: ContentUpdate): void {
  mergeState(ctx, waiting, newer.state)
  if (!newer.children) return
  if (!waiting.children) {
    waiting.children = newer.children
    return
  }
  for (const [surface, update] of newer.children) {
    const earlier = waiting.children.get(surface)
    if (earlier) mergeUpdate(ctx, earlier, update)
    else waiting.children.set(surface, update)
  }
}

const NO_SIZE: Size = { width: 0, height: 0 }

/**
 * How the surface shows its frame once the waiting update applies. One that cannot be read has no
 * size. What the update leaves out is as the ones ahead of it leave it, and not as it is now.
 */
function geometryAfter(update: ContentUpdate): BufferGeometry {
  const { surface, state } = update
  const waiting = waitingUpdates(surface)
  let frame = surface.committedBuffer
  let scale = surface.committedScale
  let transform = surface.committedTransform
  for (const { state: next } of waiting.slice(0, waiting.indexOf(update) + 1)) {
    if (next.attachChanged) frame = next.pendingBuffer
    if (next.lostFrame) frame = null
    scale = next.bufferScale ?? scale
    transform = next.bufferTransform ?? transform
  }
  const { width, height } = frame?.kind === BufferKind.Shm ? frame : NO_SIZE
  return { width, height, scale, transform, viewport: state.viewport }
}

function mergeState(ctx: UpdateContext, waiting: ContentUpdate, newer: PendingSurfaceState): void {
  const { state: target } = waiting
  const before = geometryAfter(waiting)
  if (newer.attachChanged) {
    if (target.pendingBuffer) supersedeBuffer(ctx, target.pendingBuffer, newer.pendingBuffer)
    target.attachChanged = true
    target.pendingBuffer = newer.pendingBuffer
    target.lostFrame = null
  }
  if (newer.lostFrame) loseFrame(ctx, target, newer.lostFrame)
  target.offsetX += newer.offsetX
  target.offsetY += newer.offsetY
  for (const callback of newer.frameCallbacks) target.frameCallbacks.push(callback)
  if (newer.opaqueRegionChanged) {
    target.opaqueRegionChanged = true
    target.opaqueRegion = newer.opaqueRegion
  }
  if (newer.inputRegionChanged) {
    target.inputRegionChanged = true
    target.inputRegion = newer.inputRegion
  }
  target.bufferScale = newer.bufferScale ?? target.bufferScale
  target.bufferTransform = newer.bufferTransform ?? target.bufferTransform
  target.viewport = newer.viewport
  target.stack = newer.stack ?? target.stack
  // The page never sees the geometry in between, and the damage says nothing of that change.
  const isSameShape = geometriesCompatible(before, geometryAfter(waiting))
  target.surfaceDamage = isSameShape ? joinDamage(target.surfaceDamage, newer.surfaceDamage) : []
  target.bufferDamage = isSameShape
    ? joinDamage(target.bufferDamage, newer.bufferDamage)
    : [EVERYTHING]
}

/** The lost frame replaced the one before, which would show at the size and scale of the lost one. */
function loseFrame(ctx: UpdateContext, state: PendingSurfaceState, size: Size): void {
  if (state.pendingBuffer) supersedeBuffer(ctx, state.pendingBuffer, null)
  state.pendingBuffer = null
  state.attachChanged = false
  state.lostFrame = size
}

function supersedeBuffer(
  { shm, webGpu }: UpdateContext,
  waiting: SurfaceBuffer,
  next: SurfaceBuffer | null,
): void {
  if (waiting.kind === BufferKind.Shm) {
    shm.releaseBuffer(waiting)
    return
  }
  if (waiting !== next) webGpu.replaceAttachment(waiting)
}

function applyUpdate(ctx: UpdateContext, update: ContentUpdate): AppliedUpdate {
  const events = [applyState(ctx, update.surface, update.state)]
  if (!update.children) return events
  for (const child of update.children.values()) {
    for (const event of applyUpdate(ctx, child)) events.push(event)
  }
  return events
}

function applyState(
  ctx: UpdateContext,
  surface: SurfaceState,
  state: PendingSurfaceState,
): AppliedCommit {
  if (state.stack) {
    const exists = ({ sub }: PlacedSubsurface) => !sub.destroyed
    const { below, above } = state.stack
    surface.committedStack = { below: below.filter(exists), above: above.filter(exists) }
  }
  if (state.attachChanged) replaceCommittedBuffer(ctx, surface, state.pendingBuffer)
  // The client has replaced the buffer, even though its new frame got lost.
  if (state.lostFrame && surface.hold) endHold(ctx, surface.hold)
  if (state.attachChanged || state.lostFrame) {
    noteFrame(surface, state.lostFrame ?? state.pendingBuffer)
  }
  if (state.bufferScale !== null) surface.committedScale = state.bufferScale
  if (state.bufferTransform !== null) surface.committedTransform = state.bufferTransform
  if (state.opaqueRegionChanged) surface.committedOpaqueRegion = state.opaqueRegion
  if (state.inputRegionChanged) surface.committedInputRegion = state.inputRegion
  surface.committedViewport = state.viewport
  for (const callback of state.frameCallbacks) surface.committedFrameCallbacks.push(callback)
  if (surface.committedBuffer?.kind === BufferKind.WebGpu) {
    ctx.webGpu.commitBuffer(surface.committedBuffer, state.attachChanged)
  }
  return describeCommit(ctx, surface, state)
}

function noteFrame(surface: SurfaceState, frame: Size | null): void {
  surface.drawnSize = frame && { width: frame.width, height: frame.height }
  if (frame && surface.configuredSize) surface.configuredSize.isAnswered = true
}

/**
 * Clients swap between two to four buffers. One that reuses a buffer without waiting for it makes
 * another hold with every frame, and those must not add up.
 */
const MAX_REPLACED_HOLDS = 8

/**
 * Keeps a buffer that a newer one replaced before the page could take it, until the page can take
 * the next. A client that draws as soon as it has a buffer would otherwise draw frames that nobody
 * sees, as fast as it can, and leave the page little time to show any.
 */
function replaceHold(ctx: UpdateContext, surface: SurfaceState, hold: BufferHold): void {
  if (hold.stage !== HoldStage.Reading) {
    endHold(ctx, hold)
    return
  }
  hold.stage = HoldStage.Replaced
  surface.replacedHolds.push(hold)
  if (surface.replacedHolds.length > MAX_REPLACED_HOLDS)
    endHold(ctx, surface.replacedHolds.shift()!)
}

/** The page can take another frame of the surface, or the surface has none to show any more. */
export function endReplacedHolds(ctx: Pick<UpdateContext, 'shm'>, surface: SurfaceState): void {
  for (const hold of surface.replacedHolds) endHold(ctx, hold)
  surface.replacedHolds = []
}

/** The update held the next buffer since its commit, so only the previous one changes hands. */
function replaceCommittedBuffer(
  ctx: UpdateContext,
  surface: SurfaceState,
  next: SurfaceBuffer | null,
): void {
  const previous = surface.hold
  const replaced = surface.committedBuffer
  if (replaced?.kind === BufferKind.WebGpu && replaced !== next) {
    ctx.webGpu.withdraw({ bindingKey: replaced.binding.bindingKey, ticket: replaced.ticket })
  }
  surface.committedBuffer = next
  surface.hold = next?.kind === BufferKind.Shm ? { buffer: next, stage: HoldStage.Unread } : null
  if (previous) replaceHold(ctx, surface, previous)
}

export function endHold({ shm }: Pick<UpdateContext, 'shm'>, hold: BufferHold): void {
  if (hold.stage === HoldStage.Ended) return
  hold.stage = HoldStage.Ended
  shm.releaseBuffer(hold.buffer)
}

/** Has the page get the pixels of a surface that it draws, unless it has them already. */
function readHold(surface: SurfaceState): BufferHold | null {
  const { hold } = surface
  if (!hold || hold.stage === HoldStage.Ended || !isDrawn(surface)) return null
  hold.stage = HoldStage.Reading
  return hold
}

function isDrawn({ role, roleObjectId }: SurfaceState): boolean {
  return role !== null && roleObjectId !== null && DRAWN_ROLES.has(role)
}

function snapshotSubsurface({ sub, x, y }: PlacedSubsurface): SubsurfaceSnapshot {
  const { surface, link } = sub
  return { surfaceId: surface.id, incarnation: surface.incarnation, link, x, y }
}

function describeCommit(
  { connectionGen, shm, webGpu }: UpdateContext,
  surface: SurfaceState,
  state: PendingSurfaceState,
): AppliedCommit {
  surface.commitSeq++
  const committed = surface.committedBuffer
  const toRead = readHold(surface)
  return {
    connectionGen,
    surfaceId: surface.id,
    surfaceIncarnation: surface.incarnation,
    commitSeq: surface.commitSeq,
    buffer: committed?.kind === BufferKind.Shm ? shm.snapshotBuffer(committed) : null,
    webGpuBuffer: committed?.kind === BufferKind.WebGpu ? webGpu.snapshotBuffer(committed) : null,
    bufferChanged: state.attachChanged,
    toRead,
    frameMissing: state.lostFrame !== null || surface.hold?.stage === HoldStage.Unread,
    surfaceDamage: state.surfaceDamage,
    bufferDamage: state.bufferDamage,
    bufferScale: surface.committedScale,
    bufferTransform: surface.committedTransform,
    inputRegion: surface.committedInputRegion,
    viewport: surface.committedViewport,
    windowGeometry: null,
    answers: NO_CONFIGURE,
    popupGeometry: null,
    subsurfacesBelow: surface.committedStack.below.map(snapshotSubsurface),
    subsurfacesAbove: surface.committedStack.above.map(snapshotSubsurface),
    hasFrameCallbacks: surface.committedFrameCallbacks.length > 0,
  }
}

/** A buffer the surface committed before it became a subsurface, which nothing has read yet. */
export function showUnreadBuffer(ctx: UpdateContext, surface: SurfaceState): AppliedUpdate {
  const { hold } = surface
  if (hold?.stage !== HoldStage.Unread) return []
  const state = emptyPendingState()
  state.attachChanged = true
  state.bufferDamage.push(EVERYTHING)
  return [describeCommit(ctx, surface, state)]
}

/** Applies what waits on the surface, or below it, if no parent synchronizes that any more. */
export function releaseUpdates(
  ctx: UpdateContext,
  surface: SurfaceState,
  report: ReportUpdate,
): void {
  if (isEffectivelySynchronized(surface)) return
  const sub = surface.subsurface
  if (sub?.waiting) {
    const update = sub.waiting
    sub.waiting = null
    report(applyUpdate(ctx, update))
  }
  for (const child of childrenOf(surface)) releaseUpdates(ctx, child.surface, report)
}

/**
 * Everything the surface committed that still waits, the oldest first: what each waiting update
 * of its parent took along, and then what came after the last of those.
 */
function waitingUpdates(surface: SurfaceState): ContentUpdate[] {
  const sub = surface.subsurface
  if (!sub) return []
  const taken = waitingUpdates(sub.parent).flatMap((update) => update.children?.get(surface) ?? [])
  return sub.waiting ? taken.concat(sub.waiting) : taken
}

export function waitingStates(surface: SurfaceState): PendingSurfaceState[] {
  return waitingUpdates(surface).map((update) => update.state)
}

function withdrawUpdates(sub: SubsurfaceState): ContentUpdate[] {
  const updates = waitingUpdates(sub.surface)
  for (const update of waitingUpdates(sub.parent)) update.children?.delete(sub.surface)
  sub.waiting = null
  return updates
}

/** Ends a subsurface. Its surface lives on by itself, so what it has waiting applies at once. */
export function endSubsurface(
  ctx: UpdateContext,
  sub: SubsurfaceState,
  report: ReportUpdate,
): void {
  const waiting = withdrawUpdates(sub)
  removeSubsurface(sub)
  for (const update of waiting) report(applyUpdate(ctx, update))
  releaseUpdates(ctx, sub.surface, report)
}

/** The frame callbacks that the surface's commits have not handed on: waiting, applied and new. */
export function heldCallbacks(surface: SurfaceState): readonly number[] {
  return waitingStates(surface)
    .flatMap((state) => state.frameCallbacks)
    .concat(surface.committedFrameCallbacks, surface.pending.frameCallbacks)
}

/** Lets go of every buffer of a surface that is being destroyed and no longer has children. */
export function dropSurfaceContent(ctx: UpdateContext, surface: SurfaceState): void {
  const { subsurface } = surface
  const waiting = subsurface ? withdrawUpdates(subsurface) : []
  for (const { state } of waiting) dropWaitingBuffer(ctx, state.pendingBuffer)
  if (surface.pending.pendingBuffer?.kind === BufferKind.WebGpu) {
    ctx.webGpu.abandonPendingBuffer(surface.pending.pendingBuffer)
  }
  surface.pending = emptyPendingState()
  replaceCommittedBuffer(ctx, surface, null)
  endReplacedHolds(ctx, surface)
}

function dropWaitingBuffer({ shm, webGpu }: UpdateContext, buffer: SurfaceBuffer | null): void {
  if (buffer?.kind === BufferKind.Shm) shm.releaseBuffer(buffer)
  if (buffer?.kind === BufferKind.WebGpu) webGpu.abandonPendingBuffer(buffer)
}

export function queueSurfaceFrameCallback(
  surface: SurfaceState,
  callbackId: number,
  maxCallbacks: number,
): void {
  if (heldCallbacks(surface).length + surface.publishingCallbacks >= maxCallbacks) {
    throw new ProtocolError(
      surface.id,
      WlDisplayError.NoMemory,
      `frame callback quota ${maxCallbacks} exceeded`,
    )
  }
  surface.pending.frameCallbacks.push(callbackId)
}
