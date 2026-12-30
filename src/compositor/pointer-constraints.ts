import type { WaylandConnection } from './connection'
import { intersectRect } from './damage'
import type { ProtocolObject } from './objects'
import type { PointerLockOutcomeValue, Rect } from './ports'
import { PointerLockOutcome } from './ports'
import {
  InterfaceName,
  WlDisplayError,
  ZwpConfinedPointerV1Event,
  ZwpConfinedPointerV1Request,
  ZwpLockedPointerV1Event,
  ZwpLockedPointerV1Request,
  ZwpPointerConstraintsV1Error,
  ZwpPointerConstraintsV1Lifetime,
  ZwpPointerConstraintsV1Request,
  ZwpRelativePointerManagerV1Request,
  ZwpRelativePointerV1Event,
  ZwpRelativePointerV1Request,
} from './protocol/enums'
import type { BoundSeat } from './seat-output'
import { SurfaceRole, type RegionState, type SubsurfaceState, type SurfaceState } from './surface'
import {
  asInt,
  asUint,
  fixedToFloat,
  floatToFixed,
  ProtocolError,
  WireConst,
  type DecodedArg,
} from './wire'

export const ConstraintKind = {
  Lock: 'lock',
  Confine: 'confine',
} as const

export type ConstraintKindValue = (typeof ConstraintKind)[keyof typeof ConstraintKind]

export const ConstraintPhase = {
  Inactive: 'inactive',
  Requested: 'requested',
  Active: 'active',
  Defunct: 'defunct',
} as const

export type ConstraintPhaseValue = (typeof ConstraintPhase)[keyof typeof ConstraintPhase]

const UINT32_RANGE = 0x1_0000_0000
const FIXED_EPSILON = 1 / WireConst.FixedScale

export interface SurfacePoint {
  readonly x: number
  readonly y: number
}

export interface RelativeMotion {
  readonly utimeUs: number
  readonly dx: number
  readonly dy: number
}

/** Double-buffered `set_region` / `set_cursor_position_hint` values not yet applied. */
export interface ConstraintStage {
  region: readonly Rect[] | null
  regionSet: boolean
  hint: SurfacePoint | null
}

export interface PointerConstraintState {
  readonly id: number
  readonly kind: ConstraintKindValue
  readonly surface: SurfaceState
  readonly lifetime: number
  region: readonly Rect[] | null
  hint: SurfacePoint | null
  /** Requests since the surface's last commit. */
  readonly pending: ConstraintStage
  /** Requests a cached synchronized-subsurface commit holds until its parent commits. */
  readonly cached: ConstraintStage
  phase: ConstraintPhaseValue
  armed: boolean
  /** Identifies the page lock request while `Requested` or `Active`; otherwise `null`. */
  token: number | null
}

/** Intersects two region lists; `null` means unbounded. */
export function intersectRegions(
  a: readonly Rect[] | null,
  b: readonly Rect[] | null,
): readonly Rect[] | null {
  if (a === null) return b
  if (b === null) return a
  return a.flatMap((ra) => b.flatMap((rb) => intersectRect(ra, rb) ?? []))
}

export function regionContains(region: readonly Rect[] | null, x: number, y: number): boolean {
  if (region === null) return true
  return region.some((r) => x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height)
}

/** Nearest point of the region to (x, y), or `null` when the region is empty. */
export function clampToRegion(
  region: readonly Rect[] | null,
  x: number,
  y: number,
): SurfacePoint | null {
  if (region === null || regionContains(region, x, y)) return { x, y }
  let best: SurfacePoint | null = null
  let bestDist = Infinity
  for (const r of region) {
    if (r.width <= 0 || r.height <= 0) continue
    const cx = Math.min(Math.max(x, r.x), r.x + r.width - FIXED_EPSILON)
    const cy = Math.min(Math.max(y, r.y), r.y + r.height - FIXED_EPSILON)
    const dist = (cx - x) ** 2 + (cy - y) ** 2
    if (dist >= bestDist) continue
    bestDist = dist
    best = { x: cx, y: cy }
  }
  return best
}

/** Splits a microsecond timestamp into the protocol's `utime_hi`/`utime_lo` words. */
export function splitMicroseconds(utimeUs: number): readonly [hi: number, lo: number] {
  const us = Math.max(0, Math.floor(utimeUs))
  return [Math.floor(us / UINT32_RANGE) >>> 0, (us % UINT32_RANGE) >>> 0]
}

/** A surface is mapped while it and every subsurface ancestor have a buffer. */
function isMapped(surface: SurfaceState): boolean {
  let cursor: SurfaceState | null = surface
  while (cursor) {
    if (cursor.destroyed || cursor.committedBuffer === null) return false
    if (cursor.role !== SurfaceRole.Subsurface) return true
    // wayland.xml: wl_subsurface.destroy unmaps the surface immediately. The role stays.
    const sub: SubsurfaceState | null = cursor.subsurface
    if (!sub || sub.destroyed) return false
    cursor = sub.parent
  }
  return true
}

function emptyStage(): ConstraintStage {
  return { region: null, regionSet: false, hint: null }
}

/** Moves `from`'s staged values onto `into` (newer values win) and empties `from`. */
function mergeStage(into: ConstraintStage, from: ConstraintStage): void {
  if (from.regionSet) {
    into.region = from.region
    into.regionSet = true
  }
  if (from.hint) into.hint = from.hint
  Object.assign(from, emptyStage())
}

function applyStage(c: PointerConstraintState, stage: ConstraintStage): void {
  if (stage.regionSet) c.region = stage.region
  if (stage.hint) c.hint = stage.hint
  Object.assign(stage, emptyStage())
}

function regionRects(
  conn: WaylandConnection,
  regionId: number,
  caller: number,
): readonly Rect[] | null {
  if (regionId === 0) return null
  return conn.objects
    .require<RegionState>(regionId, InterfaceName.WlRegion, caller)
    .data.rects.slice()
}

function eventFor(kind: ConstraintKindValue, active: boolean): number {
  if (kind === ConstraintKind.Lock) {
    return active ? ZwpLockedPointerV1Event.Locked : ZwpLockedPointerV1Event.Unlocked
  }
  return active ? ZwpConfinedPointerV1Event.Confined : ZwpConfinedPointerV1Event.Unconfined
}

function ifaceFor(kind: ConstraintKindValue): string {
  return kind === ConstraintKind.Lock
    ? InterfaceName.ZwpLockedPointerV1
    : InterfaceName.ZwpConfinedPointerV1
}

/**
 * Per-client state for `zwp_pointer_constraints_v1` and `zwp_relative_pointer_manager_v1`.
 *
 * Confinement is applied here by clamping reported coordinates. Locks need the browser's
 * Pointer Lock, so activation is requested from the page and confirmed with `lockOutcome`.
 */
export class PointerConstraints {
  readonly #conn: WaylandConnection
  readonly #bySurface = new Map<number, PointerConstraintState>()
  readonly #relativePointers = new Set<number>()
  #pointerX = 0
  #pointerY = 0

  constructor(conn: WaylandConnection) {
    this.#conn = conn
  }

  get relativePointerCount(): number {
    return this.#relativePointers.size
  }

  forSurface(surfaceId: number): PointerConstraintState | undefined {
    return this.#bySurface.get(surfaceId)
  }

  dispatch(obj: ProtocolObject, opcode: number, args: readonly DecodedArg[]): boolean {
    switch (obj.iface) {
      case InterfaceName.ZwpPointerConstraintsV1:
        this.#handleManager(obj, opcode, args)
        return true
      case InterfaceName.ZwpLockedPointerV1:
      case InterfaceName.ZwpConfinedPointerV1:
        this.#handleConstraint(obj as ProtocolObject<PointerConstraintState>, opcode, args)
        return true
      case InterfaceName.ZwpRelativePointerManagerV1:
        this.#handleRelativeManager(obj, opcode, args)
        return true
      case InterfaceName.ZwpRelativePointerV1:
        this.#handleRelativePointer(obj, opcode)
        return true
      default:
        return false
    }
  }

  /** Where the client was last told that the pointer is. */
  get position(): SurfacePoint {
    return { x: this.#pointerX, y: this.#pointerY }
  }

  /** Records the entered position and tries to activate a constraint there. */
  pointerEntered(surfaceId: number, x: number, y: number): void {
    this.#pointerX = x
    this.#pointerY = y
    this.#evaluateSurface(surfaceId)
  }

  pointerLeft(surfaceId: number): void {
    const c = this.#bySurface.get(surfaceId)
    if (c) this.#deactivate(c, false)
  }

  /**
   * Returns the position to report for an absolute motion, or `null` while a lock holds
   * the pointer still. Activation waits for `motionDelivered`, so `confined` follows the
   * `wl_pointer.motion` that entered the region.
   */
  filterMotion(x: number, y: number): SurfacePoint | null {
    const c = this.#focusedConstraint()
    if (c?.phase !== ConstraintPhase.Active) return this.#track(x, y)
    if (c.kind === ConstraintKind.Lock) return null
    const clamped = clampToRegion(this.#effectiveRegion(c), x, y)
    if (clamped) return this.#track(clamped.x, clamped.y)
    this.#deactivate(c, false)
    return this.#track(x, y)
  }

  /**
   * Starts or cancels the focused constraint once a motion has been delivered. An active one
   * needs no recheck: `filterMotion` kept a confinement inside its region, and a held lock
   * ignores position.
   */
  motionDelivered(): void {
    const c = this.#focusedConstraint()
    if (c && c.phase !== ConstraintPhase.Active) this.#recheck(c)
  }

  buttonPressed(): void {
    const c = this.#focusedConstraint()
    if (!c || c.phase === ConstraintPhase.Defunct) return
    c.armed = true
    this.#evaluate(c)
  }

  /**
   * Escape disarms pending and active locks until the next click. Unlike a release reported by
   * the browser, this still needs a cancellation on the page in case the browser grants the lock.
   */
  escapePressed(): void {
    for (const c of this.#bySurface.values()) {
      if (c.token === null) continue
      c.armed = false
      this.#deactivate(c, false)
    }
  }

  keyboardEntered(): void {
    const surfaceId = this.#conn.focus.pointerSurfaceId
    if (surfaceId !== null) this.#evaluateSurface(surfaceId)
  }

  keyboardLeft(): void {
    for (const c of this.#bySurface.values()) this.#deactivate(c, false)
  }

  /** A grabbing popup takes the pointer, so every constraint of this client yields. */
  popupGrabbed(): void {
    for (const c of this.#bySurface.values()) this.#deactivate(c, false)
  }

  /**
   * Handles a `wl_surface.commit` on `committedId`. `appliedIds` lists the surfaces whose state
   * the commit applied: empty for a cached synchronized-subsurface commit, otherwise the
   * committed surface plus any synchronized children flushed with it. A cached commit holds
   * the constraint's staged requests with the cached surface state; a flushed child applies
   * only what its own earlier commit cached. Every constraint is then rechecked, since an
   * applied state can unmap a parent or change an input region.
   */
  surfaceCommitted(committedId: number, appliedIds: readonly number[]): void {
    const committed = this.#bySurface.get(committedId)
    if (appliedIds.length === 0) {
      if (committed) mergeStage(committed.cached, committed.pending)
      return
    }
    this.#applyCached(appliedIds)
    if (committed) applyStage(committed, committed.pending)
    this.#recheckAll()
  }

  /** Handles cached state that applied because nothing synchronizes its surface any more. */
  updatesApplied(appliedIds: readonly number[]): void {
    this.#applyCached(appliedIds)
    this.#recheckAll()
  }

  #applyCached(appliedIds: readonly number[]): void {
    for (const id of appliedIds) {
      const c = this.#bySurface.get(id)
      if (c) applyStage(c, c.cached)
    }
  }

  /** `wl_subsurface.destroy` unmaps the surface and its descendants. */
  subsurfaceDestroyed(): void {
    this.#recheckAll()
  }

  surfaceDestroyed(surfaceId: number): void {
    const c = this.#bySurface.get(surfaceId)
    if (c) {
      this.#deactivate(c, false)
      c.phase = ConstraintPhase.Defunct
      this.#forget(c)
    }
    // Subsurfaces of a destroyed parent are unmapped with it.
    this.#recheckAll()
  }

  /**
   * Applies the page's Pointer Lock result for the request identified by `token`. A grant that
   * arrives after the pointer left the region, or focus moved, is cancelled and released.
   */
  lockOutcome(token: number, outcome: PointerLockOutcomeValue): void {
    const c = this.#byToken(token)
    if (!c) return
    if (outcome !== PointerLockOutcome.Locked) {
      this.#deactivate(c, true)
      return
    }
    if (c.phase !== ConstraintPhase.Requested) return
    if (!this.#conditionsHold(c)) {
      this.#deactivate(c, false)
      return
    }
    c.phase = ConstraintPhase.Active
    this.#send(c, true)
  }

  /** Returns whether any `relative_motion` event was sent. */
  sendRelativeMotion(motion: RelativeMotion): boolean {
    if (this.#relativePointers.size === 0 || this.#conn.focus.pointerSurfaceId === null) {
      return false
    }
    if (motion.dx === 0 && motion.dy === 0) return false
    const [hi, lo] = splitMicroseconds(motion.utimeUs)
    const dx = floatToFixed(motion.dx)
    const dy = floatToFixed(motion.dy)
    for (const id of this.#relativePointers) {
      this.#conn.sendEvent(
        id,
        InterfaceName.ZwpRelativePointerV1,
        ZwpRelativePointerV1Event.RelativeMotion,
        [hi, lo, dx, dy, dx, dy],
      )
    }
    return true
  }

  clear(): void {
    for (const c of this.#bySurface.values()) c.phase = ConstraintPhase.Defunct
    this.#bySurface.clear()
    this.#relativePointers.clear()
  }

  #track(x: number, y: number): SurfacePoint {
    this.#pointerX = x
    this.#pointerY = y
    return { x, y }
  }

  #focusedConstraint(): PointerConstraintState | undefined {
    const surfaceId = this.#conn.focus.pointerSurfaceId
    return surfaceId === null ? undefined : this.#bySurface.get(surfaceId)
  }

  #byToken(token: number): PointerConstraintState | undefined {
    for (const c of this.#bySurface.values()) {
      if (c.token === token && c.kind === ConstraintKind.Lock) return c
    }
    return undefined
  }

  #effectiveRegion(c: PointerConstraintState): readonly Rect[] | null {
    return intersectRegions(c.region, c.surface.committedInputRegion)
  }

  #evaluateSurface(surfaceId: number): void {
    const c = this.#bySurface.get(surfaceId)
    if (c) this.#evaluate(c)
  }

  /**
   * Whether a constraint may be (or stay) in effect: the surface is mapped and holds pointer
   * focus, the client holds keyboard focus, no popup grabs, and the pointer is in the region.
   */
  #conditionsHold(c: PointerConstraintState): boolean {
    const conn = this.#conn
    if (!isMapped(c.surface)) return false
    if (conn.focus.pointerSurfaceId !== c.surface.id || conn.focus.keyboardSurfaceId === null) {
      return false
    }
    if (conn.popupStack.some((popup) => popup.grabbed && !popup.destroyed)) return false
    // A held lock keeps the pointer still, so its region only gates activation.
    if (c.phase === ConstraintPhase.Active && c.kind === ConstraintKind.Lock) return true
    return regionContains(this.#effectiveRegion(c), this.#pointerX, this.#pointerY)
  }

  #recheckAll(): void {
    for (const c of this.#bySurface.values()) this.#recheck(c)
  }

  /** Starts an inactive constraint whose conditions hold, or ends one whose conditions broke. */
  #recheck(c: PointerConstraintState): void {
    if (c.phase === ConstraintPhase.Inactive) {
      this.#evaluate(c)
      return
    }
    if (c.phase !== ConstraintPhase.Defunct && !this.#conditionsHold(c)) this.#deactivate(c, false)
  }

  #evaluate(c: PointerConstraintState): void {
    if (c.phase !== ConstraintPhase.Inactive || !c.armed || !this.#conditionsHold(c)) return
    if (c.kind === ConstraintKind.Confine) {
      c.phase = ConstraintPhase.Active
      this.#send(c, true)
      return
    }
    c.phase = ConstraintPhase.Requested
    c.token = this.#conn.nextIncarnation()
    this.#conn.sink.onPointerLockRequested?.({
      connectionGen: this.#conn.connectionGen,
      token: c.token,
      surfaceId: c.surface.id,
      surfaceIncarnation: c.surface.incarnation,
    })
  }

  /** Ends a pending or active constraint. `userEnded` disarms it until the next click. */
  #deactivate(c: PointerConstraintState, userEnded: boolean): void {
    if (userEnded) c.armed = false
    if (c.phase === ConstraintPhase.Requested) {
      c.phase = ConstraintPhase.Inactive
      if (!userEnded) this.#cancelPageLock(c)
      c.token = null
      return
    }
    if (c.phase !== ConstraintPhase.Active) return
    if (c.kind === ConstraintKind.Lock && !userEnded) this.#cancelPageLock(c)
    c.token = null
    this.#send(c, false)
    if (c.lifetime === ZwpPointerConstraintsV1Lifetime.Persistent) {
      c.phase = ConstraintPhase.Inactive
      return
    }
    // pointer-constraints-unstable-v1.xml lines 61-63 raise already_constrained only "when
    // another lock or confinement is active or requested on the same surface". A defunct
    // oneshot object is neither, so it stops blocking new constraints until it is destroyed.
    c.phase = ConstraintPhase.Defunct
    this.#forget(c)
  }

  #forget(c: PointerConstraintState): void {
    if (this.#bySurface.get(c.surface.id) === c) this.#bySurface.delete(c.surface.id)
  }

  #cancelPageLock(c: PointerConstraintState): void {
    if (c.token === null) return
    this.#conn.sink.onPointerLockCancelled?.(this.#conn.connectionGen, c.token)
  }

  #send(c: PointerConstraintState, active: boolean): void {
    if (this.#conn.dead || !this.#conn.objects.get(c.id)) return
    this.#conn.sendEvent(c.id, ifaceFor(c.kind), eventFor(c.kind, active))
  }

  #handleManager(obj: ProtocolObject, opcode: number, args: readonly DecodedArg[]): void {
    if (opcode === ZwpPointerConstraintsV1Request.Destroy) {
      this.#conn.destroyClientObject(obj.id)
      return
    }
    if (
      opcode === ZwpPointerConstraintsV1Request.LockPointer ||
      opcode === ZwpPointerConstraintsV1Request.ConfinePointer
    ) {
      const kind =
        opcode === ZwpPointerConstraintsV1Request.LockPointer
          ? ConstraintKind.Lock
          : ConstraintKind.Confine
      this.#createConstraint(obj, kind, args)
      return
    }
    throw new ProtocolError(
      obj.id,
      WlDisplayError.InvalidMethod,
      `unknown zwp_pointer_constraints_v1#${opcode}`,
    )
  }

  #createConstraint(
    obj: ProtocolObject,
    kind: ConstraintKindValue,
    args: readonly DecodedArg[],
  ): void {
    const conn = this.#conn
    const id = asUint(args[0])
    const surface = conn.objects.require<SurfaceState>(
      asUint(args[1]),
      InterfaceName.WlSurface,
      obj.id,
    ).data
    conn.objects.require<BoundSeat>(asUint(args[2]), InterfaceName.WlPointer, obj.id)
    const region = regionRects(conn, asUint(args[3]), obj.id)
    const lifetime = asUint(args[4])
    if (
      lifetime !== ZwpPointerConstraintsV1Lifetime.Oneshot &&
      lifetime !== ZwpPointerConstraintsV1Lifetime.Persistent
    ) {
      throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `invalid lifetime ${lifetime}`)
    }
    if (this.#bySurface.has(surface.id)) {
      throw new ProtocolError(
        obj.id,
        ZwpPointerConstraintsV1Error.AlreadyConstrained,
        `surface ${surface.id} already has a pointer constraint`,
      )
    }
    const state: PointerConstraintState = {
      id,
      kind,
      surface,
      lifetime,
      region,
      hint: null,
      pending: emptyStage(),
      cached: emptyStage(),
      phase: ConstraintPhase.Inactive,
      armed: true,
      token: null,
    }
    conn.objects.registerClient(id, ifaceFor(kind), obj.version, state, obj.id)
    this.#bySurface.set(surface.id, state)
    this.#evaluate(state)
  }

  #handleConstraint(
    obj: ProtocolObject<PointerConstraintState>,
    opcode: number,
    args: readonly DecodedArg[],
  ): void {
    const c = obj.data
    // Both constraint interfaces share opcode 0 = destroy and keep set_region last.
    if (opcode === ZwpLockedPointerV1Request.Destroy) {
      this.#destroyConstraint(c)
      return
    }
    const setRegion =
      c.kind === ConstraintKind.Lock
        ? ZwpLockedPointerV1Request.SetRegion
        : ZwpConfinedPointerV1Request.SetRegion
    if (opcode === setRegion) {
      c.pending.region = regionRects(this.#conn, asUint(args[0]), obj.id)
      c.pending.regionSet = true
      return
    }
    if (
      c.kind === ConstraintKind.Lock &&
      opcode === ZwpLockedPointerV1Request.SetCursorPositionHint
    ) {
      c.pending.hint = { x: fixedToFloat(asInt(args[0])), y: fixedToFloat(asInt(args[1])) }
      return
    }
    throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown ${obj.iface}#${opcode}`)
  }

  #destroyConstraint(c: PointerConstraintState): void {
    if (c.phase === ConstraintPhase.Requested || c.phase === ConstraintPhase.Active) {
      if (c.kind === ConstraintKind.Lock) this.#cancelPageLock(c)
    }
    c.phase = ConstraintPhase.Defunct
    this.#forget(c)
    this.#conn.destroyClientObject(c.id)
  }

  #handleRelativeManager(obj: ProtocolObject, opcode: number, args: readonly DecodedArg[]): void {
    const conn = this.#conn
    if (opcode === ZwpRelativePointerManagerV1Request.Destroy) {
      conn.destroyClientObject(obj.id)
      return
    }
    if (opcode === ZwpRelativePointerManagerV1Request.GetRelativePointer) {
      const id = asUint(args[0])
      conn.objects.require<BoundSeat>(asUint(args[1]), InterfaceName.WlPointer, obj.id)
      if (this.#relativePointers.size >= conn.quotas.maxRelativePointersPerClient) {
        throw new ProtocolError(obj.id, WlDisplayError.NoMemory, 'relative pointer quota exceeded')
      }
      conn.objects.registerClient(id, InterfaceName.ZwpRelativePointerV1, obj.version, null, obj.id)
      this.#relativePointers.add(id)
      return
    }
    throw new ProtocolError(
      obj.id,
      WlDisplayError.InvalidMethod,
      `unknown zwp_relative_pointer_manager_v1#${opcode}`,
    )
  }

  #handleRelativePointer(obj: ProtocolObject, opcode: number): void {
    if (opcode === ZwpRelativePointerV1Request.Destroy) {
      this.#relativePointers.delete(obj.id)
      this.#conn.destroyClientObject(obj.id)
      return
    }
    throw new ProtocolError(
      obj.id,
      WlDisplayError.InvalidMethod,
      `unknown zwp_relative_pointer_v1#${opcode}`,
    )
  }
}
