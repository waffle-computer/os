import { describe, expect, test } from 'bun:test'
import {
  InterfaceName,
  PointerLockOutcome,
  WlDisplayError,
  WlPointerButtonState,
  WlPointerEvent,
  WlSubsurfaceRequest,
  WlSurfaceRequest,
  ZwpConfinedPointerV1Event,
  ZwpConfinedPointerV1Request,
  ZwpLockedPointerV1Event,
  ZwpLockedPointerV1Request,
  ZwpPointerConstraintsV1Lifetime,
  ZwpPointerConstraintsV1Request,
  ZwpRelativePointerManagerV1Request,
  ZwpRelativePointerV1Event,
  ZwpRelativePointerV1Request,
} from '../../../src/compositor'
import { ConstraintPhase } from '../../../src/compositor/pointer-constraints'
import { encodeWaylandReq } from '../../wayland-helpers'
import {
  activeLock,
  BUTTON_LEFT,
  commit,
  makeSubsurface,
  parentRequest,
  constrain,
  eventPairs,
  expectUnlockedAfterCancel,
  Id,
  protocolError,
  region,
  setup,
  type Harness,
} from './pointer-constraints-harness'

const { Oneshot, Persistent } = ZwpPointerConstraintsV1Lifetime
const UNKNOWN_REGION = 77

const lockedRequest = (opcode: number, args: number[] = []) =>
  encodeWaylandReq(Id.Locked, InterfaceName.ZwpLockedPointerV1, opcode, args)

const confinedRequest = (opcode: number, args: number[] = []) =>
  encodeWaylandReq(Id.Confined, InterfaceName.ZwpConfinedPointerV1, opcode, args)

const surfaceRequest = (opcode: number, args: number[] = []) =>
  encodeWaylandReq(Id.Surface, InterfaceName.WlSurface, opcode, args)

const destroySubsurface = () =>
  encodeWaylandReq(Id.Subsurface, InterfaceName.WlSubsurface, WlSubsurfaceRequest.Destroy)

const getRelativePointer = (id: number, pointer: number = Id.Pointer) =>
  encodeWaylandReq(
    Id.RelativeManager,
    InterfaceName.ZwpRelativePointerManagerV1,
    ZwpRelativePointerManagerV1Request.GetRelativePointer,
    [id, pointer],
  )

/** Focuses inside a 10×10 lock region and leaves the lock waiting for the page. */
function requestedLock(h: Harness): number {
  h.focus(5, 5)
  h.send(...region(0, 0, 10, 10), constrain('lock', Persistent, Id.Region))
  expect(h.requests).toHaveLength(1)
  h.events()
  return h.requests[0]!.token
}

function expectNoLockedEvent(h: Harness) {
  expect(eventPairs(h)).not.toContainEqual([Id.Locked, ZwpLockedPointerV1Event.Locked])
}

function lockedEvents(h: Harness) {
  return eventPairs(h).filter(([id]) => id === Id.Locked)
}

function relativeCount(h: Harness, id: number) {
  return h.events().filter((e) => e.objectId === id).length
}

describe('a lock waiting for the page', () => {
  test('is cancelled when the pointer leaves the region before the grant', () => {
    const h = setup()
    const token = requestedLock(h)
    h.conn.sendPointerMotion(1, 50, 50)
    expect(h.cancels).toEqual([token])
    h.conn.pointerConstraints.lockOutcome(token, PointerLockOutcome.Locked)
    expectNoLockedEvent(h)
    h.server.dispose()
  })

  test('is cancelled when set_region excludes the pointer on commit', () => {
    const h = setup()
    const token = requestedLock(h)
    h.send(
      ...region(30, 30, 5, 5, Id.Region2),
      lockedRequest(ZwpLockedPointerV1Request.SetRegion, [Id.Region2]),
    )
    expect(h.cancels).toEqual([])
    h.send(commit())
    expect(h.cancels).toEqual([token])
    h.conn.pointerConstraints.lockOutcome(token, PointerLockOutcome.Locked)
    expectNoLockedEvent(h)
    h.server.dispose()
  })

  test('is cancelled when set_input_region excludes the pointer on commit', () => {
    const h = setup()
    const token = requestedLock(h)
    h.send(
      ...region(30, 30, 5, 5, Id.Region2),
      surfaceRequest(WlSurfaceRequest.SetInputRegion, [Id.Region2]),
      commit(),
    )
    expect(h.cancels).toEqual([token])
    h.conn.pointerConstraints.lockOutcome(token, PointerLockOutcome.Locked)
    expectNoLockedEvent(h)
    h.server.dispose()
  })

  test('destroy cancels the page request without an unlocked event', () => {
    const h = setup()
    const token = requestedLock(h)
    h.send(lockedRequest(ZwpLockedPointerV1Request.Destroy))
    expect(h.cancels).toEqual([token])
    expect(lockedEvents(h)).toEqual([])
    h.conn.pointerConstraints.lockOutcome(token, PointerLockOutcome.Locked)
    expect(lockedEvents(h)).toEqual([])
    h.server.dispose()
  })

  test('a never-requested lock ignores outcomes for token 0', () => {
    const h = setup()
    h.focus(50, 50)
    h.send(...region(0, 0, 10, 10), constrain('lock', Persistent, Id.Region))
    expect(h.requests).toEqual([])
    h.conn.pointerConstraints.lockOutcome(0, PointerLockOutcome.Released)
    h.conn.sendPointerMotion(1, 5, 5)
    expect(h.requests).toHaveLength(1)
    h.server.dispose()
  })
})

describe('active constraints', () => {
  test('destroying an active lock cancels the page lock without an unlocked event', () => {
    const h = setup()
    const token = activeLock(h)
    h.events()
    h.send(lockedRequest(ZwpLockedPointerV1Request.Destroy))
    expect(h.cancels).toEqual([token])
    expect(lockedEvents(h)).toEqual([])
    h.server.dispose()
  })

  test('unmapping the surface ends a lock, and a persistent lock returns on re-map', () => {
    const h = setup()
    const token = activeLock(h)
    h.events()
    h.send(surfaceRequest(WlSurfaceRequest.Attach, [0, 0, 0]), commit())
    expectUnlockedAfterCancel(h, [token])
    expect(h.requests).toHaveLength(1)
    h.send(surfaceRequest(WlSurfaceRequest.Attach, [Id.Buffer, 0, 0]), commit())
    expect(h.requests).toHaveLength(2)
    h.server.dispose()
  })

  test('a confinement starts after the motion that entered its region', () => {
    const h = setup()
    h.focus(50, 50)
    h.send(...region(0, 0, 10, 10), constrain('confine', Persistent, Id.Region))
    h.events()
    h.conn.sendPointerMotion(1, 5, 5)
    expect(eventPairs(h)).toEqual([
      [Id.Pointer, WlPointerEvent.Motion],
      [Id.Pointer, WlPointerEvent.Frame],
      [Id.Confined, ZwpConfinedPointerV1Event.Confined],
    ])
    h.send(surfaceRequest(WlSurfaceRequest.Attach, [0, 0, 0]), commit())
    expect(eventPairs(h)).toContainEqual([Id.Confined, ZwpConfinedPointerV1Event.Unconfined])
    h.server.dispose()
  })

  test('a held lock sends no empty frames, only relative motion and its frame', () => {
    const h = setup()
    h.send(getRelativePointer(Id.Relative))
    activeLock(h)
    h.events()
    h.conn.sendPointerMotion(1, 40, 40)
    expect(eventPairs(h)).toEqual([])
    h.conn.sendPointerMotion(2, 40, 40, { utimeUs: 1, dx: 2, dy: 0 })
    expect(eventPairs(h)).toEqual([
      [Id.Relative, ZwpRelativePointerV1Event.RelativeMotion],
      [Id.Pointer, WlPointerEvent.Frame],
    ])
    h.server.dispose()
  })

  test('a shrinking confine region unconfines, and a oneshot confinement stays defunct', () => {
    const h = setup()
    h.focus(5, 5)
    h.send(constrain('confine', Oneshot))
    expect(h.conn.pointerConstraints.forSurface(Id.Surface)?.phase).toBe(ConstraintPhase.Active)
    h.events()
    h.send(
      ...region(20, 20, 5, 5),
      confinedRequest(ZwpConfinedPointerV1Request.SetRegion, [Id.Region]),
      commit(),
    )
    expect(eventPairs(h)).toContainEqual([Id.Confined, ZwpConfinedPointerV1Event.Unconfined])
    expect(h.conn.pointerConstraints.forSurface(Id.Surface)).toBeUndefined()
    h.conn.sendPointerMotion(1, 22, 22)
    expect(eventPairs(h)).not.toContainEqual([Id.Confined, ZwpConfinedPointerV1Event.Confined])
    h.server.dispose()
  })

  test('the surface input region bounds the constraint region', () => {
    const h = setup()
    h.send(...region(0, 0, 10, 10), surfaceRequest(WlSurfaceRequest.SetInputRegion, [Id.Region]))
    h.send(commit())
    h.focus(20, 20)
    h.send(constrain('confine', Persistent))
    expect(h.conn.pointerConstraints.forSurface(Id.Surface)?.phase).toBe(ConstraintPhase.Inactive)
    h.conn.sendPointerMotion(1, 5, 5)
    expect(h.conn.pointerConstraints.forSurface(Id.Surface)?.phase).toBe(ConstraintPhase.Active)
    h.server.dispose()
  })
})

describe('subsurface constraints', () => {
  const confinedPhase = (h: Harness) => h.conn.pointerConstraints.forSurface(Id.Surface)?.phase

  test('a synchronized subsurface applies set_region on the parent commit', () => {
    const h = setup()
    makeSubsurface(h, true)
    h.focus(5, 5)
    h.send(constrain('confine', Persistent))
    expect(confinedPhase(h)).toBe(ConstraintPhase.Active)
    h.events()
    h.send(
      ...region(20, 20, 5, 5),
      confinedRequest(ZwpConfinedPointerV1Request.SetRegion, [Id.Region]),
      commit(),
    )
    expect(confinedPhase(h)).toBe(ConstraintPhase.Active)
    expect(h.conn.pointerConstraints.forSurface(Id.Surface)?.region).toBeNull()
    h.send(parentRequest(WlSurfaceRequest.Commit))
    expect(eventPairs(h)).toContainEqual([Id.Confined, ZwpConfinedPointerV1Event.Unconfined])
    expect(confinedPhase(h)).toBe(ConstraintPhase.Inactive)
    h.server.dispose()
  })

  test('unmapping the parent ends a constraint on a subsurface that keeps its buffer', () => {
    const h = setup()
    makeSubsurface(h, false)
    h.focus(5, 5)
    h.send(constrain('confine', Persistent))
    expect(confinedPhase(h)).toBe(ConstraintPhase.Active)
    h.events()
    h.send(
      parentRequest(WlSurfaceRequest.Attach, [0, 0, 0]),
      parentRequest(WlSurfaceRequest.Commit),
    )
    expect(eventPairs(h)).toContainEqual([Id.Confined, ZwpConfinedPointerV1Event.Unconfined])
    expect(confinedPhase(h)).toBe(ConstraintPhase.Inactive)
    h.server.dispose()
  })

  test('destroying the parent ends a constraint on its subsurface', () => {
    const h = setup()
    makeSubsurface(h, false)
    h.focus(5, 5)
    h.send(constrain('confine', Persistent))
    h.events()
    h.send(parentRequest(WlSurfaceRequest.Destroy))
    expect(eventPairs(h)).toContainEqual([Id.Confined, ZwpConfinedPointerV1Event.Unconfined])
    h.server.dispose()
  })
})

describe('subsurface staging and destruction', () => {
  const confined = (h: Harness) => h.conn.pointerConstraints.forSurface(Id.Surface)

  test('a parent commit applies only the region the subsurface cached, not later requests', () => {
    const h = setup()
    makeSubsurface(h, true)
    h.focus(5, 5)
    h.send(constrain('confine', Persistent))
    h.send(
      ...region(0, 0, 20, 20),
      confinedRequest(ZwpConfinedPointerV1Request.SetRegion, [Id.Region]),
      commit(),
      ...region(30, 30, 5, 5, Id.Region2),
      confinedRequest(ZwpConfinedPointerV1Request.SetRegion, [Id.Region2]),
    )
    h.events()
    h.send(parentRequest(WlSurfaceRequest.Commit))
    expect(confined(h)?.region).toEqual([{ x: 0, y: 0, width: 20, height: 20 }])
    expect(confined(h)?.phase).toBe(ConstraintPhase.Active)

    h.send(commit(), parentRequest(WlSurfaceRequest.Commit))
    expect(confined(h)?.region).toEqual([{ x: 30, y: 30, width: 5, height: 5 }])
    expect(eventPairs(h)).toContainEqual([Id.Confined, ZwpConfinedPointerV1Event.Unconfined])
    h.server.dispose()
  })

  test('wl_subsurface.destroy ends an active lock on the subsurface', () => {
    const h = setup()
    makeSubsurface(h, false)
    const token = activeLock(h)
    h.events()
    h.send(destroySubsurface())
    expectUnlockedAfterCancel(h, [token])
    h.server.dispose()
  })

  test('a destroyed subsurface of an unmapped parent never activates its constraint', () => {
    const h = setup()
    makeSubsurface(h, false)
    h.send(
      parentRequest(WlSurfaceRequest.Attach, [0, 0, 0]),
      parentRequest(WlSurfaceRequest.Commit),
    )
    h.focus(5, 5)
    h.send(constrain('confine', Persistent))
    expect(confined(h)?.phase).toBe(ConstraintPhase.Inactive)
    h.send(destroySubsurface())
    h.conn.sendPointerMotion(1, 6, 6)
    h.conn.sendPointerButton(2, BUTTON_LEFT, WlPointerButtonState.Pressed)
    expect(confined(h)?.phase).toBe(ConstraintPhase.Inactive)
    expect(eventPairs(h)).not.toContainEqual([Id.Confined, ZwpConfinedPointerV1Event.Confined])
    h.server.dispose()
  })
})

describe('object lifetimes and errors', () => {
  test('destroying a relative pointer stops its events and frees its quota slot', () => {
    const h = setup({ quotas: { maxRelativePointersPerClient: 1 } })
    h.focus()
    h.send(getRelativePointer(Id.Relative))
    h.events()
    h.send(
      encodeWaylandReq(
        Id.Relative,
        InterfaceName.ZwpRelativePointerV1,
        ZwpRelativePointerV1Request.Destroy,
      ),
    )
    h.conn.sendPointerMotion(1, 6, 6, { utimeUs: 1, dx: 1, dy: 1 })
    expect(relativeCount(h, Id.Relative)).toBe(0)
    h.send(getRelativePointer(Id.Relative2))
    expect(protocolError(h.events())).toBeUndefined()
    expect(h.conn.pointerConstraints.relativePointerCount).toBe(1)
    h.server.dispose()
  })

  test('get_relative_pointer rejects an object that is not a wl_pointer', () => {
    const h = setup()
    h.send(getRelativePointer(Id.Relative, Id.Surface))
    expect(protocolError(h.events())?.slice(0, 2)).toEqual([
      Id.RelativeManager,
      WlDisplayError.InvalidObject,
    ])
    h.server.dispose()
  })

  test('destroying either manager leaves its objects working', () => {
    const h = setup()
    h.send(
      getRelativePointer(Id.Relative),
      encodeWaylandReq(
        Id.RelativeManager,
        InterfaceName.ZwpRelativePointerManagerV1,
        ZwpRelativePointerManagerV1Request.Destroy,
      ),
    )
    h.focus()
    h.send(
      constrain('lock', Persistent),
      encodeWaylandReq(
        Id.Constraints,
        InterfaceName.ZwpPointerConstraintsV1,
        ZwpPointerConstraintsV1Request.Destroy,
      ),
    )
    h.conn.pointerConstraints.lockOutcome(h.requests[0]!.token, PointerLockOutcome.Locked)
    h.conn.sendPointerMotion(1, 5, 5, { utimeUs: 1, dx: 1, dy: 0 })
    const pairs = eventPairs(h)
    expect(pairs).toContainEqual([Id.Locked, ZwpLockedPointerV1Event.Locked])
    expect(pairs).toContainEqual([Id.Relative, ZwpRelativePointerV1Event.RelativeMotion])
    h.server.dispose()
  })

  test.each([
    ['lock_pointer', () => constrain('lock', Persistent, UNKNOWN_REGION), Id.Constraints],
    ['confine_pointer', () => constrain('confine', Persistent, UNKNOWN_REGION), Id.Constraints],
  ])('%s rejects an unknown wl_region', (_name, request, caller) => {
    const h = setup()
    h.send(request())
    expect(protocolError(h.events())?.slice(0, 2)).toEqual([caller, WlDisplayError.InvalidObject])
    h.server.dispose()
  })

  test('set_region rejects an unknown wl_region', () => {
    const h = setup()
    h.send(
      constrain('lock', Persistent),
      lockedRequest(ZwpLockedPointerV1Request.SetRegion, [UNKNOWN_REGION]),
    )
    expect(protocolError(h.events())?.slice(0, 2)).toEqual([
      Id.Locked,
      WlDisplayError.InvalidObject,
    ])
    h.server.dispose()
  })

  test('a constraint whose surface was destroyed accepts requests inertly', () => {
    const h = setup()
    h.send(constrain('lock', Persistent), surfaceRequest(WlSurfaceRequest.Destroy))
    h.send(
      lockedRequest(ZwpLockedPointerV1Request.SetRegion, [0]),
      lockedRequest(ZwpLockedPointerV1Request.SetCursorPositionHint, [0, 0]),
      lockedRequest(ZwpLockedPointerV1Request.Destroy),
    )
    expect(protocolError(h.events())).toBeUndefined()
    expect(h.conn.dead).toBe(false)
    expect(h.requests).toEqual([])
    h.server.dispose()
  })
})
