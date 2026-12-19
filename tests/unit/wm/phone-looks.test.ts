import { describe, expect, test } from 'bun:test'
import { CardLook, WmCommandKind, type CardLookValue } from '../../../src/wm'
import { CardConst } from '../../../src/wm/view/cards'
import { FakeEvent, type FakeElement } from './fake-dom'
import { addWayland, MOBILE_VIEWPORT, type ViewHarness } from './harness'
import {
  animatedOverview,
  card,
  cardsOf,
  cardX,
  centred,
  closeWhenAsked,
  drag,
  expectApp,
  find,
  flick,
  focus,
  focusOrder,
  lift,
  MID_X,
  middleOf,
  offset,
  offsetY,
  overviewOpen,
  phone,
  pickUp,
  pointer,
  settle,
  step,
  swipe,
  swipeSideways,
  visible,
} from './phone-harness'

const LOOKS = Object.values(CardLook)
const COUNTS = [1, 2, 8]
const WIDTH = MOBILE_VIEWPORT.width

const names = (count: number) => Array.from({ length: count }, (_, i) => `t${i + 1}`)

/** The overview in `look` with `count` windows, on the last one. */
function picker(look: CardLookValue, count: number): ViewHarness {
  const h = animatedOverview(...names(count))
  h.views.setCardLook(look)
  settle(h)
  return h
}

/** The cards from left to right, as they are drawn. */
function drawnOrder(h: ViewHarness): string[] {
  return h.engine.windowIds.toSorted((a, b) => offset(h, a) - offset(h, b))
}

function frames(h: ViewHarness, count: number): void {
  for (let i = 0; i < count; i++) step(h)
}

const part = (h: ViewHarness, id: string, className: string): FakeElement =>
  h.frameOf(id).findFirst((el) => el.classList.contains(className))!

const title = (h: ViewHarness, id: string) => card(h, id).parentElement!.children
/** The card's title stands right before it in the document. */
const titleOf = (h: ViewHarness, id: string) => title(h, id)[title(h, id).indexOf(card(h, id)) - 1]!

for (const look of LOOKS) {
  for (const count of COUNTS) {
    describe(`The ${look} picker with ${count} windows`, () => {
      const ids = names(count)
      const last = ids.at(-1)!

      test('keeps the window order, with the app in front in the middle', () => {
        const h = picker(look, count)
        expect(drawnOrder(h)).toEqual(ids)
        expect(focusOrder(h)).toEqual(ids.concat('+'))
        expect(centred(h)).toBe(last)
        for (const [slot, id] of ids.entries()) {
          expect(offset(h, id)).toBeCloseTo(cardX(slot - count + 1, look), 6)
        }
        // Only what shows is drawn.
        expect(visible(h).length).toBeLessThanOrEqual(4)
      })

      test('opens the card that is tapped', () => {
        for (const id of visible(picker(look, count))) {
          const h = picker(look, count)
          card(h, id).click()
          settle(h)
          expectApp(h, id)
        }
      })

      test('closes the card that is flicked', () => {
        const h = picker(look, count)
        closeWhenAsked(h)
        flick(h, last)
        settle(h)
        expect(h.engine.windowIds).toEqual(ids.slice(0, -1))
        expect(overviewOpen(h)).toBe(true)
        expect(centred(h)).toBe(ids.at(-2))
      })

      test('opens a new terminal from the card at the end', () => {
        const h = picker(look, count)
        find(h, 'wos-card-new').click()
        expect(h.newTerminals).toBe(1)
        expect(overviewOpen(h)).toBe(false)
      })

      test('holds a card at half its size, and drops it back where it was', () => {
        const h = picker(look, count)
        pickUp(h, last)
        frames(h, 60)
        const held = CardConst.RearrangeScale * (1 + CardConst.HeldGrowth)
        expect(Number(h.frameOf(last).style.scale)).toBeCloseTo(held, 6)
        lift(h, middleOf(h, last))
        settle(h)
        expect(h.engine.windowIds).toEqual(ids)
        expect(centred(h)).toBe(last)
        expect(Number(h.frameOf(last).style.scale)).toBeCloseTo(cardsOf(look).pickerScale, 9)
      })

      test('goes one app along the strip with a handle swipe, as its cards stand', () => {
        const h = picker(look, count)
        h.views.toggleOverview()
        settle(h)
        swipeSideways(h, 300)
        settle(h)
        expectApp(h, ids.at(-2) ?? last)
        swipeSideways(h, -300)
        settle(h)
        expectApp(h, last)
      })
    })
  }

  describe(`A card held in the ${look} picker`, () => {
    test('stays under the finger from the first frame to the last', () => {
      const h = picker(look, 8)
      const finger = { x: MID_X + 90, y: 250 }
      const grip = (finger.x - MID_X - offset(h, 't8')) / Number(h.frameOf('t8').style.scale)
      pickUp(h, 't8', finger)
      for (let i = 0; i < 40; i++) {
        const scale = Number(h.frameOf('t8').style.scale)
        expect((finger.x - MID_X - offset(h, 't8')) / scale).toBeCloseTo(grip, 6)
        step(h)
      }
    })

    test('changes places with a neighbour, whose card shows enough to aim for', () => {
      const h = picker(look, 8)
      focus(h, 't4')
      h.views.toggleOverview()
      settle(h)
      h.views.toggleOverview()
      settle(h)
      pickUp(h, 't4')
      frames(h, 60)
      const half = (WIDTH * CardConst.RearrangeScale) / 2
      expect(offset(h, 't3') + half + WIDTH / 2).toBeGreaterThan(80)
      expect(WIDTH / 2 - (offset(h, 't5') - half)).toBeGreaterThan(80)
      const to = { x: MID_X + 125, y: 400 }
      drag(h, to)
      frames(h, 60)
      const still = offset(h, 't3')
      frames(h, 60)
      expect(offset(h, 't3')).toBe(still)
      lift(h, to)
      settle(h)
      expect(h.engine.windowIds).toEqual(['t1', 't2', 't3', 't5', 't4', 't6', 't7', 't8'])
    })
  })
}

describe('Changing the look', () => {
  test('takes every card from where it was drawn to its new place', () => {
    const h = picker(CardLook.Stacked, 8)
    const before = offset(h, 't7')
    h.views.setCardLook(CardLook.SideBySide)
    expect(offset(h, 't7')).toBeCloseTo(before, 6)
    frames(h, 3)
    expect(offset(h, 't7')).toBeLessThan(before)
    expect(offset(h, 't7')).toBeGreaterThan(cardX(-1, CardLook.SideBySide))
    settle(h)
    expect(offset(h, 't7')).toBeCloseTo(cardX(-1, CardLook.SideBySide), 6)
    expect(centred(h)).toBe('t8')
  })

  test('is there at once without motion', () => {
    const h = phone('t1', 't2')
    h.views.toggleOverview()
    h.views.setCardLook(CardLook.Overlap)
    expect(offset(h, 't1')).toBeCloseTo(cardX(-1, CardLook.Overlap), 6)
  })

  test('takes the titles along, and their icons', () => {
    const h = picker(CardLook.Stacked, 2)
    const at = () => {
      const { translate } = titleOf(h, 't2').style
      const [x, anchor] = Array.from(translate!.matchAll(/-?[\d.]+/g), Number)
      return { x: x!, anchor: anchor!, icon: Number(titleOf(h, 't2').children[0]!.style.opacity) }
    }
    const seen = [at()]
    h.views.setCardLook(CardLook.Overlap)
    seen.push(at())
    while (h.clock.pending > 0) {
      step(h)
      seen.push(at())
    }
    expect(seen[1]).toEqual(seen[0]!)
    expect(seen[0]).toMatchObject({ icon: 1 })
    expect(seen.at(-1)).toMatchObject({ x: WIDTH / 2, icon: 0 })
    for (const [i, { x, icon }] of seen.slice(1).entries()) {
      expect(Math.abs(x - seen[i]!.x)).toBeLessThan(40)
      expect(Math.abs(icon - seen[i]!.icon)).toBeLessThan(0.3)
    }
  })

  test.each([false, true])('leaves a strip under a finger there, less motion: %p', (reduced) => {
    const h = picker(CardLook.Stacked, 4)
    h.doc.defaultView.prefersReducedMotion = reduced
    const from = { x: MID_X, y: 400 }
    card(h, 't4').dispatchEvent(pointer('pointerdown', from, 0))
    drag(h, { x: MID_X + 200, y: 400 }, 100)
    h.views.setCardLook(CardLook.SideBySide)
    settle(h)
    const held = offset(h, 't3')
    drag(h, { x: MID_X + 201, y: 400 }, 1000)
    expect(offset(h, 't3') - held).toBeCloseTo(1, 1)
  })

  test('outside the picker moves nothing, and the picker opens in it', () => {
    const h = phone('t1', 't2')
    h.views.setCardLook(CardLook.Overlap)
    expectApp(h, 't2')
    h.views.toggleOverview()
    expect(offset(h, 't1')).toBeCloseTo(cardX(-1, CardLook.Overlap), 6)
  })

  test('puts a held card back', () => {
    const h = picker(CardLook.Stacked, 8)
    pickUp(h, 't8')
    drag(h, { x: MID_X - 130, y: 400 })
    frames(h, 30)
    h.views.setCardLook(CardLook.SideBySide)
    settle(h)
    expect(h.engine.windowIds).toEqual(names(8))
    expect(drawnOrder(h)).toEqual(names(8))
    expect(centred(h)).toBe('t8')
  })
})

describe('What a card shows', () => {
  test('the stack darkens the cards tucked away, and shows their icons alone', () => {
    const h = picker(CardLook.Stacked, 3)
    const dark = (id: string) => Number(part(h, id, 'wos-card-shade').style.opacity ?? 0)
    expect(dark('t3')).toBe(0)
    expect(dark('t2')).toBeGreaterThan(0.2)
    expect(dark('t1')).toBeGreaterThan(dark('t2'))
    const [icon, name] = titleOf(h, 't2').children
    expect([icon!.textContent, name!.textContent]).toEqual(['2', 't2'])
    expect(name!.style.opacity).toBe('0')
    expect(titleOf(h, 't3').children[1]!.style.opacity).toBe('1')
    h.views.setCardLook(CardLook.SideBySide)
    settle(h)
    expect(dark('t2')).toBe(0)
    expect(titleOf(h, 't2').children[1]!.style.opacity).toBe('1')
  })

  test('the screen under the app goes with it, and is drawn once', () => {
    const h = phone('t1')
    h.footer.height = 57
    h.engine.run([
      {
        kind: WmCommandKind.SetViewport,
        output: 'main',
        viewport: { ...MOBILE_VIEWPORT, height: MOBILE_VIEWPORT.height - 57 },
      },
    ])
    h.mount(addWayland('wl', { width: 100, height: 100 }))
    const layer = find(h, 'wos-wm')
    const height = (name: string) => layer.style.getPropertyValue(name)
    expect(layer.style.bottom).toBe('-57px')
    expect(height('--wos-card-height')).toBe(`${MOBILE_VIEWPORT.height}px`)
    expect(height('--wos-app-height')).toBe(`${MOBILE_VIEWPORT.height - 57 - 20}px`)
    expect(h.footer.covered).toBe(false)
    // The frame builder need not expose the kind. The engine decides which cards get keys.
    delete h.frameOf('t1').dataset.windowKind
    delete h.frameOf('wl').dataset.windowKind
    h.views.toggleOverview()
    expect(h.footer.covered).toBe(true)
    // A terminal has keys under it, and a Wayland app does not.
    expect(part(h, 't1', 'wos-card-under').children.length).toBe(1)
    expect(part(h, 'wl', 'wos-card-under').children.length).toBe(0)
    h.views.toggleOverview()
    expect(h.footer.covered).toBe(false)
  })

  test('cards lie over each other in strip order, whichever was used last', () => {
    const h = phone('t1', 't2', 't3')
    focus(h, 't1')
    h.views.toggleOverview()
    const level = (id: string) => Number(h.frameOf(id).style.getPropertyValue('--wos-card-level'))
    expect(level('t1')).toBeLessThan(level('t2'))
  })
})

/** The windows that show somewhere on the screen, with each card lying over the one to its left. */
function uncovered(h: ViewHarness): Set<string> {
  const { width, height } = cardsOf().box
  const ids = h.engine.windowIds
  const raised = ids.filter((id) => h.frameOf(id).hasAttribute('data-wm-raised'))
  const topFirst = ids
    .filter((id) => !raised.includes(id))
    .concat(raised)
    .toReversed()
  const boxes = topFirst.map((id) => {
    const scale = Number(card(h, id).style.scale)
    return { id, x: offset(h, id), y: offsetY(h, id), half: scale / 2 }
  })
  const top = (x: number, y: number) =>
    boxes.find((box) => {
      const inside = Math.abs(x - box.x) < width * box.half
      return inside && Math.abs(y - box.y) < height * box.half
    })
  const seen = new Set<string>()
  for (let x = 1 - width / 2; x < width / 2; x += 2) {
    for (const y of [-height / 4, 0, height / 4]) seen.add(top(x, y)?.id ?? '')
  }
  seen.delete('')
  return seen
}

/** Steps `count` frames; in each, the windows drawn are those that show, and next to no others. */
function expectDrawnAsShown(h: ViewHarness, count: number): void {
  for (let i = 0; i < count; i++) {
    const shows = uncovered(h)
    const drawn = visible(h)
    expect(Array.from(shows).filter((id) => !drawn.includes(id))).toEqual([])
    expect(drawn.length).toBeLessThanOrEqual(shows.size + 1)
    step(h)
  }
}

describe.each(LOOKS)('While cards move in the %s picker', (look) => {
  test.each([8, 20])('closing one of %i windows draws only those that show', (count) => {
    const h = picker(look, count)
    closeWhenAsked(h)
    const rest = visible(h).length
    flick(h, `t${count}`)
    for (let i = 0; i < 60; i++) {
      expectDrawnAsShown(h, 1)
      expect(visible(h).length).toBeLessThanOrEqual(rest + 2)
    }
    settle(h)
    expect(h.engine.windowIds).toHaveLength(count - 1)
  })

  test.each([
    { name: 'the one on the left', held: 't3', dx: 260 },
    { name: 'the middle one', held: 't4', dx: 180 },
  ])('carrying $name away leaves no gap behind it', ({ held, dx }) => {
    const h = phone(...names(8))
    h.doc.defaultView.prefersReducedMotion = false
    h.views.setCardLook(look)
    focus(h, 't4')
    h.views.toggleOverview()
    settle(h)
    expect(centred(h)).toBe('t4')
    const from = middleOf(h, held)
    pickUp(h, held, from)
    for (let i = 1; i <= 8; i++) {
      drag(h, { x: from.x + (dx * i) / 8, y: from.y }, 500 + 16 * i)
      expectDrawnAsShown(h, 1)
    }
    expectDrawnAsShown(h, 60)
    lift(h, { x: from.x + dx, y: from.y })
    expectDrawnAsShown(h, 60)
  })
})

describe('The mark on the card with keyboard focus', () => {
  const marked = (h: ViewHarness) =>
    h.engine.windowIds.filter((id) => h.frameOf(id).hasAttribute('data-wm-card-focused'))
  const key = (h: ViewHarness) => h.doc.activeElement!.dispatchEvent(new FakeEvent('keyup'))

  test('shows once a key is used in the picker, and follows focus', () => {
    const h = animatedOverview('t1', 't2')
    expect(marked(h)).toEqual([])
    key(h)
    expect(marked(h)).toEqual(['t2'])
    const focused = card(h, 't1')
    focused.focus()
    focused.dispatchEvent(new FakeEvent('focusin'))
    expect(marked(h)).toEqual(['t1'])
    h.views.toggleOverview()
    settle(h)
    expect(marked(h)).toEqual([])
  })

  test('goes when a finger takes over, and does not come back by itself', () => {
    const h = animatedOverview('t1', 't2')
    key(h)
    swipe(h, card(h, 't2'), { x: MID_X, y: 400 }, { x: MID_X + 30, y: 400 }, 300)
    settle(h)
    expect(marked(h)).toEqual([])
    h.views.toggleOverview()
    settle(h)
    h.views.toggleOverview()
    settle(h)
    expect(marked(h)).toEqual([])
  })
})
