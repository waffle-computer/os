import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { PointerLockOutcome } from '../../../src/compositor/ports'
import {
  WorkerInType,
  WorkerOutType,
  type WorkerInMessage,
} from '../../../src/compositor/worker-protocol'
import { FakeEvent, type FakeElement } from '../wm/fake-dom'
import {
  createHostHarness,
  installHostGlobals,
  makeRegistration,
  makeShmCommit,
  mapToplevel,
  type HostHarness,
} from './host-harness'

const SURFACE_ID = 10
const TOKEN = 1
/** Where the test lays out the 320x240 surface canvas, in client coordinates. */
const CANVAS_RECT = { left: 100, top: 100, width: 320, height: 240 }
const INSIDE = { x: 200, y: 200 }
const OUTSIDE = { x: 40, y: 40 }
/** A layout that moves the canvas away from `INSIDE` without the pointer moving. */
const MOVED_RECT = { left: 600, top: 400, width: 320, height: 240 }

type Point = { readonly x: number; readonly y: number }

interface LockedCanvas {
  readonly canvas: FakeElement
  /** Grants the pending request the way a browser does: lock change, then the promise. */
  readonly grant: () => Promise<void>
  readonly deny: () => Promise<void>
  readonly layOut: (rect: typeof CANVAS_RECT) => void
}

function surfaceCanvas(h: HostHarness, surfaceId: number): LockedCanvas {
  const mount = Array.from(h.mounts.values()).find((element) =>
    (element as unknown as FakeElement).findFirst(
      (node) => node.tagName === 'CANVAS' && node.dataset.surface === String(surfaceId),
    ),
  ) as unknown as FakeElement | undefined
  const canvas = mount?.findFirst(
    (node) => node.tagName === 'CANVAS' && node.dataset.surface === String(surfaceId),
  )
  if (!canvas) throw new Error(`no canvas for surface ${surfaceId}`)
  let rect = CANVAS_RECT
  canvas.getBoundingClientRect = () => rect
  let settle: { resolve: () => void; reject: (error: unknown) => void } | null = null
  Reflect.set(
    canvas,
    'requestPointerLock',
    () =>
      new Promise<void>((resolve, reject) => {
        settle = { resolve, reject }
      }),
  )
  return {
    canvas,
    layOut: (next) => {
      rect = next
    },
    grant: async () => {
      h.doc.pointerLockElement = canvas
      h.doc.body.dispatchEvent(new FakeEvent('pointerlockchange'))
      settle?.resolve()
      await h.flush()
    },
    deny: async () => {
      settle?.reject(new DOMException('no activation', 'NotAllowedError'))
      await h.flush()
    },
  }
}

/** A real pointer move anywhere in the page, seen by the document before any target. */
function movePointer(h: HostHarness, at: Point): void {
  h.doc.body.dispatchEvent(
    new FakeEvent('pointermove', { pointerType: 'mouse', clientX: at.x, clientY: at.y }),
  )
}

function boundary(canvas: FakeElement, type: 'pointerenter' | 'pointerleave', at: Point): void {
  canvas.dispatchEvent(
    new FakeEvent(type, { pointerType: 'mouse', clientX: at.x, clientY: at.y, bubbles: false }),
  )
}

function enterAt(h: HostHarness, canvas: FakeElement, at: Point): void {
  movePointer(h, at)
  boundary(canvas, 'pointerenter', at)
}

function requestLock(h: HostHarness, surfaceId = SURFACE_ID, token = TOKEN): void {
  h.deliver({
    type: WorkerOutType.PointerLockRequest,
    connectionGen: 1,
    token,
    surfaceId,
    surfaceIncarnation: 1,
  })
}

/** The pointer focus and lock messages the host sent the worker, in order. */
function pointerTrail(h: HostHarness): string[] {
  return h.posted.flatMap((message: WorkerInMessage) => {
    if (message.type === WorkerInType.PointerEnter || message.type === WorkerInType.PointerLeave) {
      return [`${message.type}:${message.surfaceId}`]
    }
    if (message.type === WorkerInType.PointerLockOutcome)
      return [`${message.type}:${message.outcome}`]
    return []
  })
}

const ENTER = `${WorkerInType.PointerEnter}:${SURFACE_ID}`
const LEAVE = `${WorkerInType.PointerLeave}:${SURFACE_ID}`
const outcome = (value: string) => `${WorkerInType.PointerLockOutcome}:${value}`

describe('CompositorHost pointer focus around Pointer Lock', () => {
  let restoreGlobals: (() => void) | undefined
  let h: HostHarness

  beforeEach(async () => {
    restoreGlobals = installHostGlobals()
    h = createHostHarness()
    await mapToplevel(h)
  })

  afterEach(() => {
    h.dispose()
    restoreGlobals?.()
  })

  test('a leave while the lock is acquired does not count when the pointer is still inside', async () => {
    const { canvas, grant } = surfaceCanvas(h, SURFACE_ID)
    enterAt(h, canvas, INSIDE)
    requestLock(h)
    // Chromium's stale hit-test: a leave with no real move behind it.
    boundary(canvas, 'pointerleave', { x: 0, y: 0 })
    await grant()
    expect(pointerTrail(h)).toEqual([ENTER, outcome(PointerLockOutcome.Locked)])
  })

  test('a real move off the surface while the lock is acquired leaves at once and no lock is reported', async () => {
    const { canvas, grant } = surfaceCanvas(h, SURFACE_ID)
    enterAt(h, canvas, INSIDE)
    requestLock(h)
    boundary(canvas, 'pointerleave', OUTSIDE)
    expect(pointerTrail(h)).toEqual([ENTER])
    movePointer(h, OUTSIDE)
    expect(pointerTrail(h)).toEqual([ENTER, LEAVE])

    // The worker answers the leave by cancelling; the browser's late grant is exited unreported.
    h.deliver({ type: WorkerOutType.PointerLockCancel, connectionGen: 1, token: TOKEN })
    await grant()
    expect(pointerTrail(h)).toEqual([ENTER, LEAVE])
    expect(h.doc.pointerLockElement).toBeNull()
  })

  test('a grant that finds the pointer outside the surface sends the leave before the lock', async () => {
    const { canvas, grant, layOut } = surfaceCanvas(h, SURFACE_ID)
    enterAt(h, canvas, INSIDE)
    requestLock(h)
    boundary(canvas, 'pointerleave', INSIDE)
    layOut(MOVED_RECT)
    await grant()
    expect(pointerTrail(h)).toEqual([ENTER, LEAVE, outcome(PointerLockOutcome.Locked)])
  })

  test('a denied lock sends the held-back leave when the pointer ended up outside', async () => {
    const { canvas, deny, layOut } = surfaceCanvas(h, SURFACE_ID)
    enterAt(h, canvas, INSIDE)
    requestLock(h)
    boundary(canvas, 'pointerleave', INSIDE)
    layOut(MOVED_RECT)
    await deny()
    expect(pointerTrail(h)).toEqual([ENTER, LEAVE, outcome(PointerLockOutcome.Failed)])
  })

  test('a denied lock keeps pointer focus when the pointer is still inside', async () => {
    const { canvas, deny } = surfaceCanvas(h, SURFACE_ID)
    enterAt(h, canvas, INSIDE)
    requestLock(h)
    boundary(canvas, 'pointerleave', { x: 0, y: 0 })
    await deny()
    expect(pointerTrail(h)).toEqual([ENTER, outcome(PointerLockOutcome.Failed)])
  })

  test('a worker cancel sends the held-back leave when the pointer ended up outside', async () => {
    const { canvas, layOut } = surfaceCanvas(h, SURFACE_ID)
    enterAt(h, canvas, INSIDE)
    requestLock(h)
    boundary(canvas, 'pointerleave', INSIDE)
    layOut(MOVED_RECT)
    h.deliver({ type: WorkerOutType.PointerLockCancel, connectionGen: 1, token: TOKEN })
    expect(pointerTrail(h)).toEqual([ENTER, LEAVE])
  })

  test('the end of a lock sends the leave when the surface moved away from the pointer', async () => {
    const { canvas, grant, layOut } = surfaceCanvas(h, SURFACE_ID)
    enterAt(h, canvas, INSIDE)
    requestLock(h)
    await grant()
    // Moves while locked keep the client position where the lock began.
    movePointer(h, OUTSIDE)
    layOut(MOVED_RECT)
    h.doc.exitPointerLock()
    expect(pointerTrail(h)).toEqual([
      ENTER,
      outcome(PointerLockOutcome.Locked),
      LEAVE,
      outcome(PointerLockOutcome.Released),
    ])
  })

  test('entering another surface first resolves a leave held back on this one', async () => {
    const other = 11
    h.deliver({
      type: WorkerOutType.ToplevelRegistered,
      registration: makeRegistration({ surfaceId: other, toplevelId: 21 }),
    })
    h.deliver({
      type: WorkerOutType.SurfaceCommit,
      payload: makeShmCommit(320, 240, { surfaceId: other }),
    })
    await h.flush()
    const first = surfaceCanvas(h, SURFACE_ID)
    const second = surfaceCanvas(h, other)
    second.layOut(MOVED_RECT)
    enterAt(h, first.canvas, INSIDE)
    requestLock(h)
    boundary(first.canvas, 'pointerleave', INSIDE)
    const onSecond = { x: MOVED_RECT.left + 10, y: MOVED_RECT.top + 10 }
    boundary(second.canvas, 'pointerenter', onSecond)
    expect(pointerTrail(h)).toEqual([ENTER, LEAVE, `${WorkerInType.PointerEnter}:${other}`])
  })
})
