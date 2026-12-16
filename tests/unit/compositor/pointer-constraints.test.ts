import { describe, expect, test } from 'bun:test'
import {
  InterfaceName,
  PointerLockOutcome,
  WaylandServer,
  WlCompositorRequest,
  WlDisplayError,
  WlDisplayEvent,
  WlDisplayRequest,
  WlPointerButtonState,
  WlPointerEvent,
  WlRegionRequest,
  WlRegistryEvent,
  WlSeatRequest,
  WlSurfaceRequest,
  XdgPopupRequest,
  XdgPositionerRequest,
  XdgSurfaceRequest,
  XdgWmBaseRequest,
  ZwpConfinedPointerV1Event,
  ZwpConfinedPointerV1Request,
  ZwpLockedPointerV1Event,
  ZwpLockedPointerV1Request,
  ZwpPointerConstraintsV1Error,
  ZwpPointerConstraintsV1Lifetime,
  ZwpPointerConstraintsV1Request,
  ZwpRelativePointerManagerV1Request,
  ZwpRelativePointerV1Event,
  floatToFixed,
  type CompositorQuotas,
  type PointerLockTarget,
} from '../../../src/compositor'
import {
  clampToRegion,
  ConstraintPhase,
  intersectRegions,
  splitMicroseconds,
} from '../../../src/compositor/pointer-constraints'
import {
  bindWaylandGlobal,
  decodeWaylandEvents,
  encodeWaylandReq,
  RecordingTransport,
} from '../../wayland-helpers'

const Id = {
  Display: 1,
  Registry: 2,
  Compositor: 3,
  Seat: 4,
  Constraints: 5,
  RelativeManager: 6,
  Surface: 10,
  Pointer: 11,
  Region: 12,
  Locked: 20,
  Confined: 21,
  Relative: 22,
  Relative2: 23,
  WmBase: 30,
  XdgSurface: 31,
  Toplevel: 32,
  Positioner: 33,
  PopupSurface: 34,
  PopupXdgSurface: 35,
  Popup: 36,
} as const

const Global = {
  Compositor: 1,
  Seat: 6,
  WmBase: 4,
  RelativeManager: 13,
  Constraints: 14,
} as const

const SEAT_VERSION = 7
const BUTTON_LEFT = 0x110
const UINT32_RANGE = 2 ** 32

const IFACES: Readonly<Record<number, string>> = {
  [Id.Display]: InterfaceName.WlDisplay,
  [Id.Registry]: InterfaceName.WlRegistry,
  [Id.Seat]: InterfaceName.WlSeat,
  [Id.Pointer]: InterfaceName.WlPointer,
  [Id.Locked]: InterfaceName.ZwpLockedPointerV1,
  [Id.Confined]: InterfaceName.ZwpConfinedPointerV1,
  [Id.Relative]: InterfaceName.ZwpRelativePointerV1,
  [Id.Relative2]: InterfaceName.ZwpRelativePointerV1,
}

function setup(quotas: Partial<CompositorQuotas> = {}) {
  const requests: PointerLockTarget[] = []
  const cancels: number[] = []
  const server = new WaylandServer({
    quotas,
    sink: {
      closeFd: () => {},
      onPointerLockRequested: (target) => requests.push(target),
      onPointerLockCancelled: (_gen, token) => cancels.push(token),
    },
  })
  const transport = new RecordingTransport()
  const conn = server.accept(transport)
  const send = (...messages: Uint8Array[]) => {
    for (const message of messages) conn.feed(message)
    server.dispatchTurn()
  }
  send(
    encodeWaylandReq(Id.Display, InterfaceName.WlDisplay, WlDisplayRequest.GetRegistry, [
      Id.Registry,
    ]),
    bindWaylandGlobal(Global.Compositor, InterfaceName.WlCompositor, 6, Id.Compositor),
    bindWaylandGlobal(Global.Seat, InterfaceName.WlSeat, SEAT_VERSION, Id.Seat),
    bindWaylandGlobal(Global.Constraints, InterfaceName.ZwpPointerConstraintsV1, 1, Id.Constraints),
    bindWaylandGlobal(
      Global.RelativeManager,
      InterfaceName.ZwpRelativePointerManagerV1,
      1,
      Id.RelativeManager,
    ),
    encodeWaylandReq(Id.Compositor, InterfaceName.WlCompositor, WlCompositorRequest.CreateSurface, [
      Id.Surface,
    ]),
    encodeWaylandReq(Id.Seat, InterfaceName.WlSeat, WlSeatRequest.GetPointer, [Id.Pointer]),
  )
  const registry = decodeWaylandEvents(transport.drainBytes(), IFACES).filter(
    (e) => e.objectId === Id.Registry && e.opcode === WlRegistryEvent.Global,
  )
  const events = () => decodeWaylandEvents(transport.drainBytes(), IFACES)
  const focus = (x = 5, y = 5) => {
    conn.sendKeyboardEnter(Id.Surface, [])
    conn.sendPointerEnter(Id.Surface, x, y)
  }
  return { server, conn, transport, requests, cancels, send, events, focus, registry }
}

function constrain(
  kind: 'lock' | 'confine',
  lifetime: number,
  region = 0,
  id: number = kind === 'lock' ? Id.Locked : Id.Confined,
) {
  const opcode =
    kind === 'lock'
      ? ZwpPointerConstraintsV1Request.LockPointer
      : ZwpPointerConstraintsV1Request.ConfinePointer
  return encodeWaylandReq(Id.Constraints, InterfaceName.ZwpPointerConstraintsV1, opcode, [
    id,
    Id.Surface,
    Id.Pointer,
    region,
    lifetime,
  ])
}

function region(x: number, y: number, width: number, height: number): Uint8Array[] {
  return [
    encodeWaylandReq(Id.Compositor, InterfaceName.WlCompositor, WlCompositorRequest.CreateRegion, [
      Id.Region,
    ]),
    encodeWaylandReq(Id.Region, InterfaceName.WlRegion, WlRegionRequest.Add, [x, y, width, height]),
  ]
}

const commit = () => encodeWaylandReq(Id.Surface, InterfaceName.WlSurface, WlSurfaceRequest.Commit)

/** Focuses the surface and takes a persistent lock that the page has granted. */
function activeLock(h: ReturnType<typeof setup>): number {
  h.focus()
  h.send(constrain('lock', ZwpPointerConstraintsV1Lifetime.Persistent))
  const token = h.requests.at(-1)!.token
  h.conn.pointerConstraints.lockOutcome(token, PointerLockOutcome.Locked)
  return token
}

function expectUnlockedAfterCancel(h: ReturnType<typeof setup>, tokens: number[]) {
  expect(h.cancels).toEqual(tokens)
  expect(h.events().map((e) => [e.objectId, e.opcode])).toContainEqual([
    Id.Locked,
    ZwpLockedPointerV1Event.Unlocked,
  ])
}

function protocolError(events: ReturnType<ReturnType<typeof setup>['events']>) {
  return events.find((e) => e.objectId === Id.Display && e.opcode === WlDisplayEvent.Error)?.args
}

describe('zwp_pointer_constraints_v1', () => {
  test('advertises both globals', () => {
    const h = setup()
    const names = h.registry.map((e) => e.args[1])
    expect(names).toContain(InterfaceName.ZwpPointerConstraintsV1)
    expect(names).toContain(InterfaceName.ZwpRelativePointerManagerV1)
    h.server.dispose()
  })

  test('lock waits for the page, suppresses absolute motion and re-arms persistent locks on click', () => {
    const h = setup()
    h.focus()
    h.send(constrain('lock', ZwpPointerConstraintsV1Lifetime.Persistent))
    expect(h.requests).toHaveLength(1)
    expect(h.requests[0]).toMatchObject({ connectionGen: h.conn.connectionGen, surfaceId: 10 })
    h.events()

    h.conn.pointerConstraints.lockOutcome(h.requests[0]!.token, PointerLockOutcome.Locked)
    expect(h.events().map((e) => [e.objectId, e.opcode])).toEqual([
      [Id.Locked, ZwpLockedPointerV1Event.Locked],
    ])

    h.conn.sendPointerMotion(1, 40, 40)
    const motion = h.events()
    expect(
      motion.some((e) => e.opcode === WlPointerEvent.Motion && e.objectId === Id.Pointer),
    ).toBe(false)

    h.conn.pointerConstraints.lockOutcome(h.requests[0]!.token, PointerLockOutcome.Released)
    expect(h.events().map((e) => [e.objectId, e.opcode])).toEqual([
      [Id.Locked, ZwpLockedPointerV1Event.Unlocked],
    ])
    const state = h.conn.pointerConstraints.forSurface(Id.Surface)!
    expect(state.phase).toBe(ConstraintPhase.Inactive)

    // A user-ended lock never re-grabs from motion alone; the next click re-arms it.
    h.conn.sendPointerMotion(2, 6, 6)
    expect(h.requests).toHaveLength(1)
    h.conn.sendPointerButton(3, BUTTON_LEFT, WlPointerButtonState.Pressed)
    expect(h.requests).toHaveLength(2)
    expect(h.requests[1]!.token).not.toBe(h.requests[0]!.token)
    h.server.dispose()
  })

  test('oneshot lock becomes defunct after unlock and frees the surface on destroy', () => {
    const h = setup()
    h.focus()
    h.send(constrain('lock', ZwpPointerConstraintsV1Lifetime.Oneshot))
    const token = h.requests[0]!.token
    h.conn.pointerConstraints.lockOutcome(token, PointerLockOutcome.Locked)
    h.conn.pointerConstraints.lockOutcome(token, PointerLockOutcome.Released)
    expect(h.conn.pointerConstraints.forSurface(Id.Surface)!.phase).toBe(ConstraintPhase.Defunct)
    h.conn.sendPointerButton(1, BUTTON_LEFT, WlPointerButtonState.Pressed)
    expect(h.requests).toHaveLength(1)

    h.send(
      encodeWaylandReq(
        Id.Locked,
        InterfaceName.ZwpLockedPointerV1,
        ZwpLockedPointerV1Request.Destroy,
      ),
      constrain('lock', ZwpPointerConstraintsV1Lifetime.Oneshot),
    )
    expect(protocolError(h.events())).toBeUndefined()
    expect(h.requests).toHaveLength(2)
    h.server.dispose()
  })

  test('failed page lock disarms until the next click and stale tokens are ignored', () => {
    const h = setup()
    h.focus()
    h.send(constrain('lock', ZwpPointerConstraintsV1Lifetime.Persistent))
    const first = h.requests[0]!.token
    h.conn.pointerConstraints.lockOutcome(first, PointerLockOutcome.Failed)
    expect(h.events().filter((e) => e.objectId === Id.Locked)).toEqual([])
    h.conn.sendPointerButton(1, BUTTON_LEFT, WlPointerButtonState.Pressed)
    const second = h.requests[1]!.token
    h.conn.pointerConstraints.lockOutcome(first, PointerLockOutcome.Locked)
    expect(h.events().filter((e) => e.objectId === Id.Locked)).toEqual([])
    h.conn.pointerConstraints.lockOutcome(second, PointerLockOutcome.Locked)
    expect(h.events().filter((e) => e.objectId === Id.Locked)).toHaveLength(1)
    h.server.dispose()
  })

  test('activation needs the pointer inside the region and set_region applies on commit', () => {
    const h = setup()
    h.focus(50, 50)
    h.send(
      ...region(0, 0, 10, 10),
      constrain('lock', ZwpPointerConstraintsV1Lifetime.Persistent, Id.Region),
    )
    expect(h.requests).toHaveLength(0)
    h.conn.sendPointerMotion(1, 5, 5)
    expect(h.requests).toHaveLength(1)
    h.conn.pointerConstraints.lockOutcome(h.requests[0]!.token, PointerLockOutcome.Released)

    h.send(
      encodeWaylandReq(Id.Region, InterfaceName.WlRegion, WlRegionRequest.Add, [100, 100, 5, 5]),
      encodeWaylandReq(
        Id.Locked,
        InterfaceName.ZwpLockedPointerV1,
        ZwpLockedPointerV1Request.SetRegion,
        [0],
      ),
      encodeWaylandReq(
        Id.Locked,
        InterfaceName.ZwpLockedPointerV1,
        ZwpLockedPointerV1Request.SetCursorPositionHint,
        [floatToFixed(2.5), floatToFixed(3)],
      ),
    )
    const state = h.conn.pointerConstraints.forSurface(Id.Surface)!
    expect(state.region).toEqual([{ x: 0, y: 0, width: 10, height: 10 }])
    expect(state.hint).toBeNull()
    h.send(commit())
    expect(state.region).toBeNull()
    expect(state.hint).toEqual({ x: 2.5, y: 3 })
    h.server.dispose()
  })

  test('confine activates in the worker, clamps motion and ends on pointer leave', () => {
    const h = setup()
    h.focus()
    h.send(
      ...region(0, 0, 20, 20),
      constrain('confine', ZwpPointerConstraintsV1Lifetime.Persistent, Id.Region),
    )
    expect(h.requests).toEqual([])
    expect(h.events().map((e) => [e.objectId, e.opcode])).toContainEqual([
      Id.Confined,
      ZwpConfinedPointerV1Event.Confined,
    ])
    h.conn.sendPointerMotion(1, 100, 3)
    const motion = h
      .events()
      .find((e) => e.opcode === WlPointerEvent.Motion && e.objectId === Id.Pointer)
    expect(motion?.args.slice(1)).toEqual([floatToFixed(20 - 1 / 256), floatToFixed(3)])

    h.conn.sendPointerLeave(Id.Surface)
    expect(h.events().map((e) => [e.objectId, e.opcode])).toContainEqual([
      Id.Confined,
      ZwpConfinedPointerV1Event.Unconfined,
    ])
    expect(h.conn.pointerConstraints.forSurface(Id.Surface)!.phase).toBe(ConstraintPhase.Inactive)

    h.conn.sendPointerEnter(Id.Surface, 4, 4)
    expect(h.conn.pointerConstraints.forSurface(Id.Surface)!.phase).toBe(ConstraintPhase.Active)
    h.send(
      encodeWaylandReq(
        Id.Confined,
        InterfaceName.ZwpConfinedPointerV1,
        ZwpConfinedPointerV1Request.Destroy,
      ),
    )
    expect(h.conn.pointerConstraints.forSurface(Id.Surface)).toBeUndefined()
    h.server.dispose()
  })

  test('raises already_constrained for a second constraint on one surface', () => {
    const h = setup()
    h.send(
      constrain('lock', ZwpPointerConstraintsV1Lifetime.Oneshot),
      constrain('confine', ZwpPointerConstraintsV1Lifetime.Oneshot),
    )
    expect(protocolError(h.events())).toEqual([
      Id.Constraints,
      ZwpPointerConstraintsV1Error.AlreadyConstrained,
      'surface 10 already has a pointer constraint',
    ])
    expect(h.conn.dead).toBe(true)
    h.server.dispose()
  })

  test('rejects an unknown lifetime and a non-pointer object', () => {
    const bad = setup()
    bad.send(constrain('lock', 3))
    expect(protocolError(bad.events())?.slice(0, 2)).toEqual([
      Id.Constraints,
      WlDisplayError.InvalidMethod,
    ])
    bad.server.dispose()

    const wrong = setup()
    wrong.send(
      encodeWaylandReq(
        Id.Constraints,
        InterfaceName.ZwpPointerConstraintsV1,
        ZwpPointerConstraintsV1Request.LockPointer,
        [Id.Locked, Id.Surface, Id.Surface, 0, ZwpPointerConstraintsV1Lifetime.Oneshot],
      ),
    )
    expect(protocolError(wrong.events())).toBeDefined()
    expect(wrong.conn.dead).toBe(true)
    wrong.server.dispose()
  })

  test('a grabbing popup ends an active lock and blocks re-activation while it is up', () => {
    const h = setup()
    h.send(
      bindWaylandGlobal(Global.WmBase, InterfaceName.XdgWmBase, 6, Id.WmBase),
      encodeWaylandReq(Id.WmBase, InterfaceName.XdgWmBase, XdgWmBaseRequest.GetXdgSurface, [
        Id.XdgSurface,
        Id.Surface,
      ]),
      encodeWaylandReq(Id.XdgSurface, InterfaceName.XdgSurface, XdgSurfaceRequest.GetToplevel, [
        Id.Toplevel,
      ]),
      encodeWaylandReq(Id.WmBase, InterfaceName.XdgWmBase, XdgWmBaseRequest.CreatePositioner, [
        Id.Positioner,
      ]),
      encodeWaylandReq(
        Id.Positioner,
        InterfaceName.XdgPositioner,
        XdgPositionerRequest.SetSize,
        [20, 20],
      ),
      encodeWaylandReq(
        Id.Positioner,
        InterfaceName.XdgPositioner,
        XdgPositionerRequest.SetAnchorRect,
        [0, 0, 4, 4],
      ),
      encodeWaylandReq(
        Id.Compositor,
        InterfaceName.WlCompositor,
        WlCompositorRequest.CreateSurface,
        [Id.PopupSurface],
      ),
      encodeWaylandReq(Id.WmBase, InterfaceName.XdgWmBase, XdgWmBaseRequest.GetXdgSurface, [
        Id.PopupXdgSurface,
        Id.PopupSurface,
      ]),
      encodeWaylandReq(Id.PopupXdgSurface, InterfaceName.XdgSurface, XdgSurfaceRequest.GetPopup, [
        Id.Popup,
        Id.XdgSurface,
        Id.Positioner,
      ]),
    )
    const token = activeLock(h)
    const serial = h.conn.sendPointerButton(1, BUTTON_LEFT, WlPointerButtonState.Pressed)
    h.events()

    h.send(
      encodeWaylandReq(Id.Popup, InterfaceName.XdgPopup, XdgPopupRequest.Grab, [Id.Seat, serial]),
    )
    expectUnlockedAfterCancel(h, [token])
    h.conn.sendPointerButton(2, BUTTON_LEFT, WlPointerButtonState.Pressed)
    expect(h.requests).toHaveLength(1)
    h.server.dispose()
  })

  test('keyboard leave, surface destroy and disconnect release page locks', () => {
    const h = setup()
    const token = activeLock(h)
    h.events()
    h.conn.sendKeyboardLeave(Id.Surface)
    expectUnlockedAfterCancel(h, [token])

    h.conn.sendKeyboardEnter(Id.Surface, [])
    expect(h.requests).toHaveLength(2)
    h.send(encodeWaylandReq(Id.Surface, InterfaceName.WlSurface, WlSurfaceRequest.Destroy))
    expect(h.cancels).toEqual([token, h.requests[1]!.token])
    expect(h.conn.pointerConstraints.forSurface(Id.Surface)).toBeUndefined()

    h.conn.dispose()
    expect(h.conn.pointerConstraints.relativePointerCount).toBe(0)
    h.server.dispose()
  })
})

describe('zwp_relative_pointer_v1', () => {
  test('encodes microsecond timestamps and fixed deltas for every relative pointer', () => {
    const h = setup()
    h.send(
      encodeWaylandReq(
        Id.RelativeManager,
        InterfaceName.ZwpRelativePointerManagerV1,
        ZwpRelativePointerManagerV1Request.GetRelativePointer,
        [Id.Relative, Id.Pointer],
      ),
    )
    h.conn.sendPointerMotion(1, 3, 3, { utimeUs: 9, dx: 1, dy: 1 })
    expect(h.events().filter((e) => e.objectId === Id.Relative)).toEqual([])

    h.focus()
    h.events()
    h.conn.sendPointerMotion(1, 4, 4, { utimeUs: 3 * UINT32_RANGE + 7, dx: 1.5, dy: -2.25 })
    const rel = h.events().filter((e) => e.objectId === Id.Relative)
    expect(rel).toHaveLength(1)
    expect(rel[0]!.opcode).toBe(ZwpRelativePointerV1Event.RelativeMotion)
    const dx = floatToFixed(1.5)
    const dy = floatToFixed(-2.25)
    expect(rel[0]!.args).toEqual([3, 7, dx, dy, dx, dy])

    h.conn.sendPointerMotion(2, 4, 4, { utimeUs: 10, dx: 0, dy: 0 })
    expect(h.events().filter((e) => e.objectId === Id.Relative)).toEqual([])
    h.server.dispose()
  })

  test('enforces the per-client relative pointer quota', () => {
    const h = setup({ maxRelativePointersPerClient: 1 })
    const get = (id: number) =>
      encodeWaylandReq(
        Id.RelativeManager,
        InterfaceName.ZwpRelativePointerManagerV1,
        ZwpRelativePointerManagerV1Request.GetRelativePointer,
        [id, Id.Pointer],
      )
    h.send(get(Id.Relative), get(Id.Relative2))
    expect(protocolError(h.events())?.slice(0, 2)).toEqual([
      Id.RelativeManager,
      WlDisplayError.NoMemory,
    ])
    h.server.dispose()
  })
})

describe('constraint geometry', () => {
  test('intersects regions with null as unbounded and clamps to the nearest rect', () => {
    const a = [{ x: 0, y: 0, width: 10, height: 10 }]
    const b = [{ x: 5, y: 5, width: 10, height: 10 }]
    expect(intersectRegions(null, null)).toBeNull()
    expect(intersectRegions(a, null)).toBe(a)
    expect(intersectRegions(a, b)).toEqual([{ x: 5, y: 5, width: 5, height: 5 }])
    expect(intersectRegions(a, [{ x: 20, y: 20, width: 1, height: 1 }])).toEqual([])
    expect(clampToRegion(a, 3, 4)).toEqual({ x: 3, y: 4 })
    expect(clampToRegion(a, -5, 50)).toEqual({ x: 0, y: 10 - 1 / 256 })
    expect(clampToRegion([], 1, 1)).toBeNull()
  })

  test('splits microseconds into hi/lo words', () => {
    expect(splitMicroseconds(0)).toEqual([0, 0])
    expect(splitMicroseconds(UINT32_RANGE - 1)).toEqual([0, UINT32_RANGE - 1])
    expect(splitMicroseconds(5 * UINT32_RANGE + 42)).toEqual([5, 42])
  })
})
