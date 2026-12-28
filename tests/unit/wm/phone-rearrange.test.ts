import { describe, expect, test } from 'bun:test'
import { DestinationKind, Direction, WmCommandKind, type WmCommand } from '../../../src/wm'
import { CardConst } from '../../../src/wm/view/cards'
import { EdgeScrollConst } from '../../../src/wm/view/edge-scroll'
import { FakeEvent, type FakeElement } from './fake-dom'
import { addTerminal, MOBILE_VIEWPORT, type ViewHarness } from './harness'
import {
  MID_X,
  animatedOverview,
  batch,
  card,
  CARD_SCALE,
  cardsOf,
  centred,
  drag,
  escape,
  expectApp,
  find,
  focus,
  focusOrder,
  lift,
  lifted,
  middleOf,
  offset,
  overviewOpen,
  phone,
  pickUp,
  pointer,
  remove,
  settle,
  step,
  visible,
} from './phone-harness'

const STRIP_Y = 400
const WIDTH = MOBILE_VIEWPORT.width
/** From one card to the next while one is held. */
const PITCH = cardsOf().rearrangePitch
const FOUR = ['t1', 't2', 't3', 't4']
const EIGHT = Array.from({ length: 8 }, (_, i) => `t${i + 1}`)

/** Records every command the views send from now on. */
function watch(h: ViewHarness): WmCommand[] {
  const sent: WmCommand[] = []
  const run = h.engine.run.bind(h.engine)
  h.engine.run = (commands) => {
    sent.push(...commands)
    run(commands)
  }
  return sent
}

function frames(h: ViewHarness, count: number): void {
  for (let i = 0; i < count; i++) step(h)
}

/** The strip at rest under a held card. */
function rest(h: ViewHarness): void {
  frames(h, 60)
}

function scaleOf(h: ViewHarness, id: string): number {
  return Number(h.frameOf(id).style.scale)
}

/** The held card, if one is drawn above the others. */
function raised(h: ViewHarness): string | undefined {
  return h.engine.windowIds.find((id) => h.frameOf(id).hasAttribute('data-wm-raised'))
}

/** The cards from left to right, as they are drawn. */
function drawnOrder(h: ViewHarness): string[] {
  return h.engine.windowIds.toSorted((a, b) => offset(h, a) - offset(h, b))
}

function live(h: ViewHarness): FakeElement {
  return find(h, 'wos-wm-announcement')
}

/** How far (in slots) past its own a finger takes a card that goes one place over. */
const OVER = 0.6

/** Holds card `id` where it is drawn and moves the finger `slots` cards sideways. */
function carry(h: ViewHarness, id: string, slots: number): { x: number; y: number } {
  const from = middleOf(h, id)
  pickUp(h, id, from)
  rest(h)
  const to = { x: from.x + slots * PITCH, y: from.y }
  drag(h, to)
  rest(h)
  return to
}

/** A finger that pressed the last card, whose window closes under it, and what is sent after. */
function pressClosing(): { h: ViewHarness; sent: readonly WmCommand[] } {
  const h = picker('t4', ...FOUR)
  card(h, 't4').dispatchEvent(pointer('pointerdown', { x: MID_X, y: STRIP_Y }, 0))
  remove(h, 't4')
  return { h, sent: watch(h) }
}

/** The picker with the strip on `front`, whose windows have the order of `ids`. */
function picker(front: string, ...ids: string[]): ViewHarness {
  const h = animatedOverview(...ids)
  h.views.toggleOverview()
  settle(h)
  focus(h, front)
  h.views.toggleOverview()
  settle(h)
  return h
}

describe('Holding a card', () => {
  test('lifts it above the others, under the finger, as the strip zooms out', () => {
    const h = picker('t2', ...FOUR)
    const finger = { x: MID_X + 60, y: STRIP_Y - 100 }
    pickUp(h, 't2', finger)
    expect(raised(h)).toBe('t2')
    rest(h)
    expect(scaleOf(h, 't1')).toBeCloseTo(CardConst.RearrangeScale, 6)
    expect(scaleOf(h, 't2')).toBeCloseTo(CardConst.RearrangeScale * (1 + CardConst.HeldGrowth), 6)
    // The finger is on the same point of the card as when it was pressed.
    expect((finger.x - MID_X - offset(h, 't2')) / scaleOf(h, 't2')).toBeCloseTo(60 / CARD_SCALE, 6)
    // Enough of both neighbours shows to aim for.
    const beside = WIDTH / 2 - PITCH + (WIDTH * CardConst.RearrangeScale) / 2
    expect(beside).toBeGreaterThan(80)
    expect(drawnOrder(h)).toEqual(FOUR)
  })

  test('a second pickup takes the raised frame and hit target from a landing card', () => {
    const h = picker('t2', ...FOUR)
    pickUp(h, 't2')
    rest(h)
    lift(h, middleOf(h, 't2'))
    expect(raised(h)).toBe('t2')
    expect(card(h, 't2').hasAttribute('data-wm-raised')).toBe(true)
    pickUp(h, 't1')
    for (const id of FOUR) {
      expect(h.frameOf(id).hasAttribute('data-wm-raised')).toBe(id === 't1')
      expect(card(h, id).hasAttribute('data-wm-raised')).toBe(id === 't1')
    }
    lift(h, middleOf(h, 't1'))
    settle(h)
    expect(raised(h)).toBeUndefined()
    expect(card(h, 't1').hasAttribute('data-wm-raised')).toBe(false)
  })

  test('follows the finger sideways, and less and less up and down', () => {
    const h = picker('t2', ...FOUR)
    pickUp(h, 't2')
    rest(h)
    const y = () => Number.parseFloat(h.frameOf('t2').style.transform!.split(', ')[1]!)
    drag(h, { x: MID_X + 40, y: STRIP_Y })
    step(h)
    expect(offset(h, 't2')).toBeCloseTo(40, 6)
    const drawnY = [-100, -200, -300].map((dy) => {
      drag(h, { x: MID_X + 40, y: STRIP_Y + dy })
      step(h)
      return y() * scaleOf(h, 't2')
    })
    expect(drawnY[0]!).toBeLessThan(0)
    expect(drawnY[0]!).toBeGreaterThan(-100)
    expect(drawnY[2]! - drawnY[1]!).toBeGreaterThan(drawnY[1]! - drawnY[0]!)
    lift(h, { x: MID_X + 40, y: STRIP_Y - 300 })
    settle(h)
    expect(h.log.closes).toEqual([])
    expect(focusOrder(h)).toEqual(['t1', 't2', 't3', 't4', '+'])
  })

  test('the others make room as it passes halfway, and the engine hears nothing', () => {
    const h = picker('t2', ...FOUR)
    pickUp(h, 't2')
    rest(h)
    const sent = watch(h)
    const at = (slots: number) => {
      drag(h, { x: MID_X + slots * PITCH, y: STRIP_Y })
      rest(h)
      return offset(h, 't3')
    }
    expect(at(0.52)).toBeCloseTo(PITCH, 6)
    expect(at(0.6)).toBeCloseTo(0, 6)
    // A finger that trembles on the halfway point never sends the card back and forth.
    expect(at(0.48)).toBeCloseTo(0, 6)
    expect(at(0.4)).toBeCloseTo(PITCH, 6)
    expect(sent).toEqual([])
    expect(focusOrder(h)).toEqual(['t1', 't2', 't3', 't4', '+'])
  })

  test('dropping it moves its window once, and the picker stays open on it', () => {
    const h = picker('t2', ...FOUR)
    const at = carry(h, 't1', OVER)
    const sent = watch(h)
    const configures = h.log.configures.length
    lift(h, at)
    settle(h)
    const beside = { kind: DestinationKind.Beside, windowId: 't3', side: Direction.Left }
    expect(sent).toEqual([{ kind: WmCommandKind.Place, id: 't1', to: beside }])
    expect(h.log.configures.length).toBe(configures)
    expect(h.engine.windowIds).toEqual(['t2', 't1', 't3', 't4'])
    expect(focusOrder(h)).toEqual(['t2', 't1', 't3', 't4', '+'])
    expect(overviewOpen(h)).toBe(true)
    expect(centred(h)).toBe('t1')
    expect(scaleOf(h, 't1')).toBe(CARD_SCALE)
    expect(raised(h)).toBeUndefined()
    expect(live(h).textContent).toBe('t1, 2 of 4')
    // It stays there when apps switch.
    card(h, 't3').click()
    settle(h)
    h.views.toggleOverview()
    settle(h)
    expect(focusOrder(h)).toEqual(['t2', 't1', 't3', 't4', '+'])
  })

  test('a drop carries on from where the card and its neighbours are drawn', () => {
    const h = picker('t2', ...FOUR)
    pickUp(h, 't2')
    rest(h)
    const to = { x: MID_X + 0.8 * PITCH, y: STRIP_Y + 60 }
    drag(h, to)
    step(h)
    const before = FOUR.map((id) => offset(h, id))
    lift(h, to)
    const after = FOUR.map((id) => offset(h, id))
    for (const [i, x] of after.entries()) expect(x).toBeCloseTo(before[i]!, 6)
    expect(raised(h)).toBe('t2')
    settle(h)
    expect(drawnOrder(h)).toEqual(['t1', 't3', 't2', 't4'])
  })

  test('held and let go where it was, it changes nothing and opens nothing', () => {
    const h = picker('t2', ...FOUR)
    const sent = watch(h)
    pickUp(h, 't3')
    rest(h)
    lift(h, middleOf(h, 't3'))
    card(h, 't3').dispatchEvent(new FakeEvent('click', { detail: 1 }))
    settle(h)
    expect(sent).toEqual([])
    expect(overviewOpen(h)).toBe(true)
    expect(centred(h)).toBe('t3')
    expect(live(h).textContent).toBe('')
    h.views.toggleOverview()
    settle(h)
    expectApp(h, 't2')
  })

  test('a press that moves, lifts or is let go before the hold still pans, closes or opens', () => {
    const moved = (dx: number, dy: number) => {
      const h = picker('t2', ...FOUR)
      card(h, 't2').dispatchEvent(pointer('pointerdown', middleOf(h, 't2'), 0))
      drag(h, { x: MID_X + dx, y: STRIP_Y + dy }, 100)
      h.doc.defaultView.runTimers()
      rest(h)
      expect(raised(h)).toBeUndefined()
      return h
    }
    expect(offset(moved(50, 0), 't2')).toBeCloseTo(50, 6)
    expect(scaleOf(moved(0, -50), 't2')).toBe(CARD_SCALE)
    const tapped = picker('t2', ...FOUR)
    card(tapped, 't3').dispatchEvent(pointer('pointerdown', middleOf(tapped, 't3'), 0))
    lift(tapped, middleOf(tapped, 't3'))
    tapped.doc.defaultView.runTimers()
    card(tapped, 't3').click()
    settle(tapped)
    expect(tapped.engine.focusedId).toBe('t3')
    expect(overviewOpen(tapped)).toBe(false)
  })

  test('a card whose window closes before the hold is not picked up', () => {
    const { h, sent } = pressClosing()
    h.doc.defaultView.runTimers()
    rest(h)
    expect(scaleOf(h, 't3')).toBe(CARD_SCALE)
    // The rest of the press is on the glass: it pans, and lifts no card.
    const to = { x: MID_X + 50, y: STRIP_Y }
    drag(h, to)
    expect(scaleOf(h, 't3')).toBe(CARD_SCALE)
    lift(h, to)
    settle(h)
    expect(sent).toEqual([])
    expect(centred(h)).toBe('t3')
    expect(focusOrder(h)).toEqual(['t1', 't2', 't3', '+'])
    expect(drawnOrder(h)).toEqual(['t1', 't2', 't3'])
    expect(live(h).textContent).toBe('')
  })

  test('a press whose card closed pulls the strip, not a card that is gone', () => {
    const { h, sent } = pressClosing()
    settle(h)
    const up = { x: MID_X, y: 0 }
    drag(h, up, 100)
    expect(lifted(h, 't3')).toBeLessThan(0)
    lift(h, up)
    settle(h)
    expect(sent).toEqual([])
    expect(lifted(h, 't3')).toBeCloseTo(0, 6)
  })

  test('Enter on a focused card does nothing while a finger holds or pans the strip', () => {
    const h = picker('t2', ...FOUR)
    pickUp(h, 't2')
    rest(h)
    // A keyboard's click has no pointer behind it.
    card(h, 't2').dispatchEvent(new FakeEvent('click', { detail: 0 }))
    rest(h)
    expect(scaleOf(h, 't3')).toBeCloseTo(CardConst.RearrangeScale, 6)
    expect(raised(h)).toBe('t2')
    lift(h, middleOf(h, 't2'))
    settle(h)

    card(h, 't2').dispatchEvent(pointer('pointerdown', { x: MID_X, y: STRIP_Y }, 0))
    drag(h, { x: MID_X + 50, y: STRIP_Y }, 100)
    card(h, 't2').dispatchEvent(new FakeEvent('click', { detail: 0 }))
    rest(h)
    expect(scaleOf(h, 't2')).toBe(CARD_SCALE)
    lift(h, { x: MID_X + 50, y: STRIP_Y })
    settle(h)
    expect(overviewOpen(h)).toBe(true)

    card(h, 't2').dispatchEvent(new FakeEvent('click', { detail: 0 }))
    settle(h)
    expectApp(h, 't2')
  })

  test('the glass and + Term are not picked up', () => {
    const h = picker('t4', ...FOUR)
    const plus = find(h, 'wos-card-new')
    for (const target of [plus, find(h, 'wos-overview')]) {
      target.dispatchEvent(pointer('pointerdown', { x: MID_X, y: STRIP_Y }, 0))
      h.doc.defaultView.runTimers()
      rest(h)
      expect(scaleOf(h, 't4')).toBe(CARD_SCALE)
      lift(h, { x: MID_X, y: STRIP_Y })
    }
  })

  test('without motion the cards jump to their places', () => {
    const h = phone(...FOUR)
    h.views.toggleOverview()
    pickUp(h, 't4')
    expect(scaleOf(h, 't3')).toBeCloseTo(CardConst.RearrangeScale, 9)
    const to = { x: MID_X - PITCH, y: STRIP_Y }
    drag(h, to)
    step(h)
    expect(offset(h, 't3')).toBeCloseTo(0, 6)
    lift(h, to)
    expect(centred(h)).toBe('t4')
    expect(scaleOf(h, 't3')).toBe(CARD_SCALE)
    // The frame asked for by the last move finds nothing left to do.
    step(h)
    expect(h.clock.pending).toBe(0)
    expect(focusOrder(h)).toEqual(['t1', 't2', 't4', 't3', '+'])
  })
})

describe('Scrolling with a held card', () => {
  const LEFT = { x: 0, y: STRIP_Y }
  const RIGHT = { x: WIDTH, y: STRIP_Y }

  test('an edge takes a card from one end of the strip to the other, and stops there', () => {
    const h = picker('t1', ...EIGHT)
    pickUp(h, 't1')
    rest(h)
    drag(h, RIGHT)
    frames(h, 400)
    expect(h.clock.pending).toBe(0)
    // The last card's place is all on screen, against the edge the finger is on.
    const end = WIDTH / 2 - (WIDTH * CardConst.RearrangeScale) / 2
    expect(offset(h, 't8')).toBeCloseTo(end - PITCH, 6)
    expect(visible(h)).toContain('t8')
    lift(h, RIGHT)
    settle(h)
    expect(h.engine.windowIds).toEqual(EIGHT.slice(1).concat('t1'))
    expect(centred(h)).toBe('t1')

    pickUp(h, 't1')
    rest(h)
    drag(h, LEFT)
    frames(h, 400)
    expect(h.clock.pending).toBe(0)
    lift(h, LEFT)
    settle(h)
    expect(h.engine.windowIds).toEqual(EIGHT)
    expect(centred(h)).toBe('t1')
  })

  test('the card stays under the finger while the strip scrolls under it', () => {
    const h = picker('t1', ...EIGHT)
    pickUp(h, 't1')
    rest(h)
    const x = WIDTH - 30
    drag(h, { x, y: STRIP_Y })
    frames(h, 40)
    const passing = offset(h, 't5')
    frames(h, 10)
    expect(offset(h, 't5')).toBeLessThan(passing)
    expect(offset(h, 't1')).toBeCloseTo(x - MID_X, 6)
  })

  test('a card that just took the next place leaves the strip still', () => {
    for (const held of [-30, 0, 15, 30]) {
      for (const slots of [-1, 1]) {
        const h = picker('t4', ...EIGHT)
        const from = { x: MID_X + held, y: STRIP_Y }
        pickUp(h, 't4', from)
        rest(h)
        drag(h, { x: from.x + slots * (0.54 * PITCH + EdgeScrollConst.RestPx), y: STRIP_Y })
        rest(h)
        const order = drawnOrder(h)
        expect(order.indexOf('t4')).toBe(3 + slots)
        const still = offset(h, 't4') - offset(h, 't2')
        frames(h, 120)
        expect(offset(h, 't4') - offset(h, 't2')).toBe(still)
        expect(h.clock.pending).toBe(0)
      }
    }
  })

  test('a card that is alone never scrolls', () => {
    const h = picker('t1', 't1')
    pickUp(h, 't1')
    rest(h)
    for (const edge of [LEFT, RIGHT]) {
      drag(h, edge)
      rest(h)
    }
    lift(h, RIGHT)
    settle(h)
    expect(centred(h)).toBe('t1')
    expect(h.clock.pending).toBe(0)
  })
})

describe('A hold that is abandoned', () => {
  function expectPutBack(h: ViewHarness, sent: readonly WmCommand[]): void {
    expect(raised(h)).toBeUndefined()
    settle(h)
    expect(sent.filter((command) => command.kind === WmCommandKind.Place)).toEqual([])
    expect(focusOrder(h)).toEqual(['t1', 't2', 't3', 't4', '+'])
    expect(drawnOrder(h)).toEqual(FOUR)
    expect(centred(h)).toBe('t2')
    expect(scaleOf(h, 't2')).toBe(CARD_SCALE)
  }

  test('puts the card and the strip back where they were', () => {
    const cancels: ((h: ViewHarness) => void)[] = [
      (h) => {
        expect(escape(h).down.defaultPrevented).toBe(true)
      },
      (h) => h.doc.body.dispatchEvent(pointer('pointercancel', { x: 0, y: 0 }, 2000)),
      (h) => h.doc.defaultView.dispatchEvent(new FakeEvent('blur')),
      (h) => {
        h.doc.visibilityState = 'hidden'
        h.doc.body.dispatchEvent(new FakeEvent('visibilitychange'))
      },
    ]
    for (const cancel of cancels) {
      const h = picker('t2', ...FOUR)
      const sent = watch(h)
      carry(h, 't3', -OVER)
      cancel(h)
      frames(h, 40)
      expect(overviewOpen(h)).toBe(true)
      expectPutBack(h, sent)
      // Nothing more comes of the finger, which is still down.
      drag(h, { x: 0, y: STRIP_Y })
      lift(h, { x: 0, y: STRIP_Y })
      expect(h.clock.pending).toBe(0)
      expect(sent).toEqual([])
    }
  })

  test('a screen that turns or resizes puts it back', () => {
    const h = picker('t2', ...FOUR)
    const sent = watch(h)
    carry(h, 't3', -OVER)
    batch(h, {
      kind: WmCommandKind.SetViewport,
      output: 'main',
      viewport: { ...MOBILE_VIEWPORT, height: 700 },
    })
    frames(h, 40)
    expectPutBack(h, sent)
  })

  test('the overview chord puts it back on its way to the app', () => {
    const h = picker('t2', ...FOUR)
    carry(h, 't3', -OVER)
    h.views.toggleOverview()
    settle(h)
    expect(overviewOpen(h)).toBe(false)
    expect(h.engine.focusedId).toBe('t2')
    expect(h.engine.windowIds).toEqual(FOUR)
    expect(visible(h)).toEqual(['t2'])
  })

  test('a window that opens in front closes the picker and puts it back', () => {
    const h = picker('t2', ...FOUR)
    carry(h, 't3', -OVER)
    h.mount(addTerminal('t5'))
    h.engine.frame.flush()
    settle(h)
    expect(h.engine.windowIds).toEqual(FOUR.concat('t5'))
    expect(raised(h)).toBeUndefined()
  })
})

describe('Windows that change under a held card', () => {
  test('closing the held window puts the picker back without it', () => {
    const h = picker('t2', ...FOUR)
    const sent = watch(h)
    const at = carry(h, 't3', -OVER)
    remove(h, 't3')
    lift(h, at)
    settle(h)
    expect(sent.filter((command) => command.kind === WmCommandKind.Place)).toEqual([])
    expect(focusOrder(h)).toEqual(['t1', 't2', 't4', '+'])
    expect(centred(h)).toBe('t2')
  })

  test('closing others leaves it held, under the finger, where it is among the rest', () => {
    const h = picker('t2', ...FOUR)
    const at = carry(h, 't1', OVER)
    const x = offset(h, 't1')
    const drawn = offset(h, 't4')
    remove(h, 't3')
    expect(raised(h)).toBe('t1')
    expect(offset(h, 't1')).toBeCloseTo(x, 6)
    expect(offset(h, 't4')).toBeCloseTo(drawn, 6)
    lift(h, at)
    settle(h)
    expect(h.engine.windowIds).toEqual(['t2', 't1', 't4'])
  })

  test('closing the card it would go before drops it before the next one', () => {
    const h = picker('t2', ...FOUR)
    const at = carry(h, 't1', OVER)
    // The window goes in the same frame as the finger: nothing was drawn since.
    h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 't3' }])
    lift(h, at)
    settle(h)
    expect(h.engine.windowIds).toEqual(['t2', 't1', 't4'])
  })

  test('the held window closing as the finger lifts drops nothing', () => {
    const h = picker('t2', ...FOUR)
    const at = carry(h, 't1', OVER)
    h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 't1' }])
    const sent = watch(h)
    lift(h, at)
    settle(h)
    expect(sent.filter((command) => command.kind === WmCommandKind.Place)).toEqual([])
    expect(h.engine.windowIds).toEqual(['t2', 't3', 't4'])
  })

  test('a window that opens behind, or an app that takes focus, leaves it held', () => {
    const h = picker('t2', ...FOUR)
    const at = carry(h, 't1', OVER)
    h.mount(addTerminal('t5', { focus: false }))
    h.engine.frame.flush()
    focus(h, 't4')
    expect(raised(h)).toBe('t1')
    lift(h, at)
    settle(h)
    expect(h.engine.windowIds).toEqual(['t2', 't1', 't3', 't4', 't5'])
    expect(overviewOpen(h)).toBe(true)
  })

  test('an abandoned hold leaves the strip by the card it was on, once that closes', () => {
    const h = picker('t2', ...FOUR)
    carry(h, 't3', -OVER)
    remove(h, 't2')
    escape(h)
    settle(h)
    expect(h.engine.windowIds).toEqual(['t1', 't3', 't4'])
    expect(centred(h)).toBe('t3')
  })
})

describe('Moving the focused card with the keyboard', () => {
  function key(h: ViewHarness, code: string): FakeEvent {
    const target = h.doc.activeElement ?? h.doc.body
    const event = new FakeEvent('keydown', { altKey: true, shiftKey: true, code })
    target.dispatchEvent(event)
    target.dispatchEvent(new FakeEvent('keyup', { altKey: true, shiftKey: true, code }))
    return event
  }

  test('moves it one place, keeps focus on it and says where it is', () => {
    const h = picker('t2', ...FOUR)
    const moves = [
      { code: 'ArrowRight', order: ['t1', 't3', 't2', 't4'], says: 't2, 3 of 4' },
      { code: 'ArrowRight', order: ['t1', 't3', 't4', 't2'], says: 't2, 4 of 4' },
      { code: 'ArrowLeft', order: ['t1', 't3', 't2', 't4'], says: 't2, 3 of 4' },
    ]
    for (const { code, order, says } of moves) {
      expect(key(h, code).defaultPrevented).toBe(true)
      settle(h)
      expect(h.engine.windowIds).toEqual(order)
      expect(focusOrder(h)).toEqual(order.concat('+'))
      expect(h.doc.activeElement).toBe(card(h, 't2'))
      expect(centred(h)).toBe('t2')
      expect(live(h).textContent).toBe(says)
    }
  })

  test('stops at both ends and says so, and leaves + Term alone', () => {
    const h = picker('t4', ...FOUR)
    key(h, 'ArrowRight')
    expect(live(h).textContent).toBe('Nothing right of t4')
    find(h, 'wos-card-new').focus()
    const sent = watch(h)
    key(h, 'ArrowLeft')
    expect(sent).toEqual([])
    card(h, 't1').focus()
    key(h, 'ArrowLeft')
    expect(live(h).textContent).toBe('Nothing left of t1')
    expect(h.engine.windowIds).toEqual(FOUR)
  })

  test('a window that closes in the same frame is not moved, nor counted', () => {
    const closing = picker('t2', ...FOUR)
    closing.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 't2' }])
    const sent = watch(closing)
    key(closing, 'ArrowRight')
    settle(closing)
    expect(sent).toEqual([])
    expect(live(closing).textContent).toBe('')

    const beside = picker('t2', ...FOUR)
    beside.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 't3' }])
    key(beside, 'ArrowRight')
    settle(beside)
    expect(beside.engine.windowIds).toEqual(['t1', 't4', 't2'])
    expect(live(beside).textContent).toBe('t2, 3 of 3')
  })

  test('does nothing while a finger holds a card', () => {
    const h = picker('t2', ...FOUR)
    const sent = watch(h)
    pickUp(h, 't2')
    rest(h)
    key(h, 'ArrowRight')
    expect(sent).toEqual([])
    expect(raised(h)).toBe('t2')
  })

  test('moves the app on the screen while the picker is closed', () => {
    const h = phone(...FOUR)
    expect(key(h, 'ArrowLeft').defaultPrevented).toBe(true)
    settle(h)
    expect(h.engine.windowIds).toEqual(['t1', 't2', 't4', 't3'])
    expect(live(h).textContent).toBe('t4, 3 of 4')
    expectApp(h, 't4')
  })
})
