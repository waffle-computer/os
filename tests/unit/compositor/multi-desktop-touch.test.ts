import { describe, expect, test } from 'bun:test'
import { WlTouchEvent, WorkerInType } from '../../../src/compositor'
import { FakeDocument, FakeEvent, type FakeElement } from '../wm/fake-dom'
import { installPage, layer } from './page-harness'
import {
  ackConfigure,
  CLIENT,
  destroySurface,
  draw,
  getTouch,
  Id,
  openOther,
  WIDE,
} from './worker-client'

type TestPage = ReturnType<ReturnType<typeof installPage>>

function sendTouch(el: FakeElement, type: string, pointerId: number, x: number, y: number): void {
  el.dispatchEvent(new FakeEvent(type, { pointerType: 'touch', pointerId, clientX: x, clientY: y }))
}

function rawTouchEvents(page: TestPage, from = 0) {
  return page.gate
    .events(CLIENT)
    .slice(from)
    .filter(({ objectId }) => objectId === Id.Touch)
}

function cancelCount(page: TestPage, from: number): number {
  return rawTouchEvents(page, from).filter((e) => e.opcode === WlTouchEvent.Cancel).length
}

function mountHostFor(page: TestPage, surfaceId: number) {
  for (const [windowId, element] of page.host.mounts) {
    if (element.dataset.surface === String(surfaceId)) {
      return { windowId, hostEl: element as unknown as FakeElement }
    }
  }
  throw new Error(`No mount for surface ${surfaceId}`)
}

describe('cross-document protocol contact IDs and reconciled touch cancellation', () => {
  const page = installPage()

  async function openTwoWindowsAcrossDocs() {
    await page().send([getTouch], draw(Id.Parent, Id.WideBuffer), openOther)
    await ackConfigure(page().gate, Id.OtherXdg)
    await page().send(draw(Id.Other, Id.WideBuffer))
    await page().shows({
      [Id.Parent]: [layer(Id.Parent, WIDE)],
      [Id.Other]: [layer(Id.Other, WIDE)],
    })
    const secondary = new FakeDocument()
    const first = mountHostFor(page(), Id.Parent)
    const second = mountHostFor(page(), Id.Other)
    secondary.adoptNode(second.hostEl)
    secondary.body.append(second.hostEl)
    return { secondary, first, second }
  }

  async function admitBothTouches(first: FakeElement, second: FakeElement) {
    const start = page().gate.events(CLIENT).length
    sendTouch(first, 'pointerdown', 1, 2, 2)
    sendTouch(second, 'pointerdown', 1, 4, 4)
    page().step()
    await page().send()
    return start
  }

  test('allocates distinct monotonic protocol contact IDs for identical browser pointerIds across documents and never reuses in-flight IDs', async () => {
    const { first, second } = await openTwoWindowsAcrossDocs()
    const start = await admitBothTouches(first.hostEl, second.hostEl)

    const downs = rawTouchEvents(page(), start).filter((e) => e.opcode === WlTouchEvent.Down)
    expect(downs).toHaveLength(2)
    const idA = downs[0]!.args[3] as number
    const idB = downs[1]!.args[3] as number
    expect(idA).toBe(1)
    expect(idB).toBe(2)

    // Lifting and pressing again with browser pointerId=1 gets monotonic ID 3 (never reuses 1).
    const afterUp = page().gate.events(CLIENT).length
    sendTouch(first.hostEl, 'pointerup', 1, 2, 2)
    sendTouch(first.hostEl, 'pointerdown', 1, 3, 3)
    page().step()
    await page().send()

    const next = rawTouchEvents(page(), afterUp)
    expect(next.find((e) => e.opcode === WlTouchEvent.Up)!.args[2]).toBe(idA)
    expect(next.find((e) => e.opcode === WlTouchEvent.Down)!.args[3]).toBe(3)
  })

  test('invalidates affected local captures before releasing and suppresses synchronous/late moves and ups', async () => {
    const { first } = await openTwoWindowsAcrossDocs()
    sendTouch(first.hostEl, 'pointerdown', 7, 2, 2)
    page().step()
    await page().send()

    // Simulate a browser firing synchronous pointermove/pointerup during releasePointerCapture.
    const origRelease = first.hostEl.releasePointerCapture.bind(first.hostEl)
    first.hostEl.releasePointerCapture = (id: number) => {
      origRelease(id)
      sendTouch(first.hostEl, 'pointermove', id, 5, 5)
      sendTouch(first.hostEl, 'pointerup', id, 5, 5)
    }

    page().host.posted.length = 0
    page().host.host.retireWindowSeat(first.windowId)
    sendTouch(first.hostEl, 'pointermove', 7, 6, 6)
    sendTouch(first.hostEl, 'pointerup', 7, 6, 6)

    expect(page().host.posted.map((m) => m.type)).toEqual([WorkerInType.TouchCancel])
    expect(first.hostEl.pointerCaptures).toEqual([])
  })

  test('admitted forced loss cancels once across sibling roots, blocks new downs until settled, and invalidates sibling captures', async () => {
    const { secondary, first, second } = await openTwoWindowsAcrossDocs()
    await admitBothTouches(first.hostEl, second.hostEl)
    expect(first.hostEl.pointerCaptures).toEqual([1])
    expect(second.hostEl.pointerCaptures).toEqual([1])

    const beforeCancel = page().gate.events(CLIENT).length
    page().host.posted.length = 0
    secondary.defaultView.dispatchEvent(new FakeEvent('pagehide'))

    // While TouchCancel is unresolved, new touch downs on the same connection are blocked.
    sendTouch(first.hostEl, 'pointerdown', 9, 3, 3)
    expect(page().host.posted.some((m) => m.type === WorkerInType.TouchDown)).toBe(false)

    page().step()
    await page().send()
    expect(cancelCount(page(), beforeCancel)).toBe(1)

    // Sibling capture on docA was invalidated and released on settle; late moves/ups drop.
    expect(first.hostEl.pointerCaptures).toEqual([])
    page().host.posted.length = 0
    sendTouch(first.hostEl, 'pointermove', 1, 6, 6)
    sendTouch(first.hostEl, 'pointerup', 1, 6, 6)
    expect(page().host.posted).toEqual([])

    // Connection is now unblocked: a fresh touch down succeeds.
    sendTouch(first.hostEl, 'pointerdown', 9, 3, 3)
    expect(page().host.posted.map((m) => m.type)).toEqual([WorkerInType.TouchDown])
  })

  test('if all lost downs were rejected, retires only lost routes and lets admitted siblings continue', async () => {
    const { secondary, first, second } = await openTwoWindowsAcrossDocs()
    sendTouch(first.hostEl, 'pointerdown', 1, 2, 2)
    page().step()
    await page().send()

    // Queue a touch down on docB, then destroy its surface before the worker sees it.
    sendTouch(second.hostEl, 'pointerdown', 2, 4, 4)
    await page().send(destroySurface(Id.Other))

    const beforeCancel = page().gate.events(CLIENT).length
    secondary.defaultView.dispatchEvent(new FakeEvent('pagehide'))

    // Blocked while admission is unresolved.
    const queuedBefore = page().host.posted.length
    sendTouch(first.hostEl, 'pointerdown', 8, 3, 3)
    expect(page().host.posted.length).toBe(queuedBefore)

    // Worker rejects TouchDown on destroyed Id.Other -> NO connection-wide cancel.
    page().step()
    await page().send()
    expect(cancelCount(page(), beforeCancel)).toBe(0)

    // Admitted sibling on docA keeps moving and ending normally, and new downs are unblocked.
    const afterSettle = page().gate.events(CLIENT).length
    sendTouch(first.hostEl, 'pointermove', 1, 5, 5)
    sendTouch(first.hostEl, 'pointerup', 1, 5, 5)
    sendTouch(first.hostEl, 'pointerdown', 8, 3, 3)
    page().step()
    await page().send()
    expect(rawTouchEvents(page(), afterSettle).map((e) => e.opcode)).toEqual([
      WlTouchEvent.Motion,
      WlTouchEvent.Frame,
      WlTouchEvent.Up,
      WlTouchEvent.Frame,
      WlTouchEvent.Down,
      WlTouchEvent.Frame,
    ])
  })

  test('losing admitted touches on two sibling roots together still emits exactly one connection-wide cancel', async () => {
    const { first, second } = await openTwoWindowsAcrossDocs()
    await admitBothTouches(first.hostEl, second.hostEl)

    const beforeCancel = page().gate.events(CLIENT).length
    page().host.host.retireWindowSeat(first.windowId)
    page().host.host.retireWindowSeat(second.windowId)
    page().step()
    await page().send()

    expect(cancelCount(page(), beforeCancel)).toBe(1)
  })

  test('posts TouchCancel and blocks connection before releasing captures during loseContacts and settleCancel', async () => {
    const { secondary, first, second } = await openTwoWindowsAcrossDocs()
    await admitBothTouches(first.hostEl, second.hostEl)

    // Re-entrant pointerdown during loseContacts' releasePointerCapture must see TouchCancel already posted and blocked.
    let cancelPostedBeforeRelease = false
    const origSecondRelease = second.hostEl.releasePointerCapture.bind(second.hostEl)
    second.hostEl.releasePointerCapture = (id: number) => {
      cancelPostedBeforeRelease = page().host.posted.some(
        (m) => m.type === WorkerInType.TouchCancel,
      )
      origSecondRelease(id)
      sendTouch(first.hostEl, 'pointerdown', 10, 3, 3)
    }

    // Re-entrant pointerdown during settleCancel's sibling releasePointerCapture must still be blocked.
    let siblingReleased = false
    const origFirstRelease = first.hostEl.releasePointerCapture.bind(first.hostEl)
    first.hostEl.releasePointerCapture = (id: number) => {
      siblingReleased = true
      origFirstRelease(id)
      sendTouch(first.hostEl, 'pointerdown', 11, 3, 3)
    }

    page().host.posted.length = 0
    secondary.defaultView.dispatchEvent(new FakeEvent('pagehide'))
    expect(cancelPostedBeforeRelease).toBe(true)
    expect(page().host.posted.map((m) => m.type)).toEqual([WorkerInType.TouchCancel])

    page().step()
    await page().send()
    expect(siblingReleased).toBe(true)
    expect(page().host.posted.some((m) => m.type === WorkerInType.TouchDown)).toBe(false)

    // Once settleCancel completes, a fresh touch down succeeds.
    page().host.posted.length = 0
    sendTouch(first.hostEl, 'pointerdown', 12, 3, 3)
    expect(page().host.posted.map((m) => m.type)).toEqual([WorkerInType.TouchDown])
  })

  test('retires a stale cross-document contact on pointerdown when a pointerId is reused after adoption', async () => {
    const { secondary, first } = await openTwoWindowsAcrossDocs()
    sendTouch(first.hostEl, 'pointerdown', 1, 2, 2)
    page().step()
    await page().send()

    // Adopt first.hostEl into secondary without retiring its prior touch seat first.
    secondary.adoptNode(first.hostEl)
    secondary.body.append(first.hostEl)

    page().host.posted.length = 0
    sendTouch(first.hostEl, 'pointerdown', 1, 4, 4)
    expect(page().host.posted.map((m) => m.type)).toEqual([WorkerInType.TouchCancel])
  })
})
