import { describe, expect, test } from 'bun:test'
import { CardLook, type CardLookValue } from '../../../src/wm'
import { SwipeConst } from '../../../src/wm/sensors/swipe'
import {
  CardConst,
  CardLayout,
  cardTransform,
  titlePlace,
  type CardAway,
  type CardPlacement,
  type StripPose,
} from '../../../src/wm/view/cards'

const BOX = { x: 0, y: 0, width: 390, height: 800 }
const WIDTH = BOX.width
const APP_PITCH = WIDTH + CardConst.GapPx
const LOOKS = Object.values(CardLook)

const at = (pose: Partial<StripPose>): StripPose => ({
  progress: 0,
  zoom: 0,
  morph: 1,
  slot: 0,
  y: 0,
  ...pose,
})
const PICKER = at({ progress: 1 })

const left = ({ x, scale }: CardPlacement) => WIDTH / 2 + x - (WIDTH * scale) / 2
const right = ({ x, scale }: CardPlacement) => WIDTH / 2 + x + (WIDTH * scale) / 2
const top = ({ y, scale }: CardPlacement) => BOX.height / 2 + y - (BOX.height * scale) / 2
const bottom = ({ y, scale }: CardPlacement) => BOX.height / 2 + y + (BOX.height * scale) / 2

const IN_PLACE: CardAway = { aside: 0, pull: 0, lift: 0, raise: 0 }

/** The cards in slots 0 to `count - 1` that are drawn, with those in `away` out of their places. */
function drawn(
  cards: CardLayout,
  pose: StripPose,
  count: number,
  away: Readonly<Record<number, Partial<CardAway>>> = {},
  raised = -1,
): number[] {
  const slots = Array.from({ length: count + 1 }, (_, slot) => slot)
  const placed = slots.map((slot) => cards.place(pose, slot, { ...IN_PLACE, ...away[slot] }))
  const showing = cards.showing(placed, raised)
  return slots.slice(0, count).filter((slot) => showing[slot])
}

/** How much of each card in slots 0 to `count - 1` shows on the screen, under the ones over it. */
function showing(cards: CardLayout, pose: StripPose, count: number): number[] {
  const all = Array.from({ length: count + 1 }, (_, slot) => cards.place(pose, slot))
  return all.slice(0, count).map((card, slot) => {
    const over = all[slot + 1]!
    return Math.min(right(card), left(over), WIDTH) - Math.max(left(card), 0)
  })
}

const each = (run: (cards: CardLayout, look: CardLookValue) => void) => () => {
  for (const look of LOOKS) run(new CardLayout(BOX, look), look)
}

describe('Cards in every look', () => {
  test(
    'the app fills the screen at rest, with its neighbours out of sight beside it',
    each((cards) => {
      const app = cards.place(at({ slot: 2 }), 2)
      expect(app).toMatchObject({ x: 0, y: 0, scale: 1, depth: 0, dim: 0 })
      expect(cards.place(at({ slot: 2 }), 1).x).toBeCloseTo(-APP_PITCH, 9)
      expect(drawn(cards, at({ slot: 2 }), 5)).toEqual([2])
      expect(drawn(cards, at({ slot: 1.999 }), 5)).toEqual([1, 2])
      expect(drawn(cards, at({ slot: 2.001 }), 5)).toEqual([2, 3])
    }),
  )

  test(
    'the middle card is most of the screen, under room for its title, and all of it shows',
    each((cards) => {
      const card = cards.place(PICKER, 0)
      expect(card.x).toBe(0)
      expect(card.scale).toBeGreaterThan(0.8)
      expect(top(card)).toBeGreaterThanOrEqual(CardConst.TitleGapPx + CardConst.TitleHeightPx)
      expect(bottom(card)).toBeLessThanOrEqual(BOX.height - CardConst.BelowPx)
      // A short screen makes cards smaller, not cut off.
      const short = new CardLayout({ ...BOX, height: 420 }, cards.look)
      const { scale, y } = short.place(PICKER, 0)
      expect((420 * (1 - scale)) / 2 + y).toBeGreaterThanOrEqual(CardConst.AbovePx - 1e-9)
    }),
  )

  test(
    'cards run from left to right, and enough of both neighbours shows to tap',
    each((cards) => {
      const pose = { ...PICKER, slot: 4 }
      const xs = Array.from({ length: 9 }, (_, slot) => left(cards.place(pose, slot)))
      expect(xs.toSorted((a, b) => a - b)).toEqual(xs)
      const shows = showing(cards, pose, 8)
      expect(shows[3]!).toBeGreaterThanOrEqual(20)
      expect(WIDTH - left(cards.place(pose, 5))).toBeGreaterThanOrEqual(20)
    }),
  )

  test(
    'a card is drawn if, and only if, some of it shows',
    each((cards) => {
      const expectDrawnWhereShown = (pose: StripPose) => {
        const shows = showing(cards, pose, 8)
        const visible = drawn(cards, pose, 8)
        const cardsWhere = (test: (share: number) => boolean) =>
          shows.flatMap((share, card) => (test(share) ? [card] : []))
        for (const card of cardsWhere((share) => share > 0.01)) expect(visible).toContain(card)
        // The gap beside a card counts as it, so it may be drawn a little early.
        const hidden = cardsWhere((share) => share < -2 * CardConst.GapPx)
        for (const card of hidden) expect(visible).not.toContain(card)
        expect(visible.length).toBeLessThanOrEqual(5)
      }
      for (let slot = 0; slot <= 7; slot += 0.05) {
        for (const progress of [0.4, 1]) expectDrawnWhereShown(at({ progress, slot }))
      }
    }),
  )

  test(
    'the middle card follows the finger one to one, with no jerk as it crosses the middle',
    each((cards) => {
      const pitch = cards.pitch(PICKER)
      const step = 0.001
      const x = (slot: number) => cards.place({ ...PICKER, slot }, 0).x
      expect(x(-1) - x(0)).toBeCloseTo(pitch, 9)
      expect((x(0) - x(step)) / (pitch * step)).toBeCloseTo(1, 1)
      expect((x(-step) - x(0)) / (pitch * step)).toBeCloseTo(1, 6)
    }),
  )

  test(
    'a held card leaves the strip level, and bigger than a third of the screen',
    each((cards) => {
      const pose = { ...PICKER, zoom: 1, slot: 3 }
      const row = [1, 2, 3, 4, 5].map((slot) => cards.place(pose, slot))
      for (const [i, card] of row.entries()) {
        expect(card).toMatchObject({ scale: CardConst.RearrangeScale, depth: 0, dim: 0 })
        expect(card.x).toBeCloseTo((i - 2) * cards.rearrangePitch, 9)
      }
    }),
  )

  test(
    'a card out of its place shows what it hid, and hides what it is drawn over',
    each((cards) => {
      const pose = { ...PICKER, slot: 6 }
      const rest = drawn(cards, pose, 8)
      const [first] = rest
      const behind = first! - 1
      const peeks = left(cards.place(pose, behind)) > -WIDTH
      for (const away of [{ lift: -300 }, { pull: 200 }]) {
        const shown = drawn(cards, pose, 8, { [first!]: away })
        expect(shown).toEqual(
          peeks && cards.look === CardLook.Stacked ? [behind].concat(rest) : rest,
        )
      }
      // Held right over the middle card, which is smaller.
      const pull = -cards.place(pose, 7, { ...IN_PLACE, raise: 1 }).x
      const over = drawn(cards, pose, 8, { 7: { pull, raise: 1 } }, 7)
      expect(over).not.toContain(6)
      expect(over).toContain(7)
    }),
  )

  test(
    'cards on their way to other places are drawn where some of them shows, and nowhere else',
    each((cards) => {
      const pose = { ...PICKER, slot: 18 }
      const rest = drawn(cards, pose, 20)
      for (let aside = -1; aside <= 0; aside += 0.05) {
        const away = Object.fromEntries(Array.from({ length: 20 }, (_, slot) => [slot, { aside }]))
        expect(drawn(cards, pose, 20, away).length).toBeLessThanOrEqual(rest.length + 1)
      }
    }),
  )

  test(
    'changing looks starts where the last one drew the cards',
    each((cards, look) => {
      for (const from of LOOKS) {
        const morph = new CardLayout(BOX, look, from)
        const old = new CardLayout(BOX, from)
        for (const slot of [-3, -1, 0, 1]) {
          const start = morph.place({ ...PICKER, morph: 0 }, slot)
          expect(start.x).toBeCloseTo(old.place(PICKER, slot).x, 9)
          expect(start.scale).toBeCloseTo(old.place(PICKER, slot).scale, 9)
          expect(morph.place(PICKER, slot).x).toBeCloseTo(cards.place(PICKER, slot).x, 9)
        }
      }
    }),
  )
})

describe('What tells the looks apart', () => {
  const card = (look: CardLookValue, slot: number) => new CardLayout(BOX, look).place(PICKER, slot)

  test('stacked cards tuck away on the left, smaller and darker the deeper they are', () => {
    const [first, second, third] = [-1, -2, -3].map((slot) => card(CardLook.Stacked, slot))
    expect(left(card(CardLook.Stacked, 0)) - left(first!)).toBeGreaterThan(20)
    expect(left(first!) - left(second!)).toBeGreaterThan(10)
    expect(first!.scale).toBeGreaterThan(second!.scale)
    expect(second!.scale).toBeGreaterThan(third!.scale)
    expect(first!.dim).toBeLessThan(second!.dim)
    // The one on the right lies over the middle card's edge.
    expect(left(card(CardLook.Stacked, 1))).toBeLessThan(right(card(CardLook.Stacked, 0)))
  })

  test('side by side no card touches another, and overlapping ones lie over the last', () => {
    const gap = (look: CardLookValue) => left(card(look, 1)) - right(card(look, 0))
    expect(gap(CardLook.SideBySide)).toBeGreaterThan(0)
    expect(gap(CardLook.Overlap)).toBeLessThan(0)
    for (const look of [CardLook.SideBySide, CardLook.Overlap]) {
      for (const slot of [-2, -1, 1]) {
        expect(card(look, slot)).toMatchObject({ scale: card(look, 0).scale, depth: 0, dim: 0 })
      }
    }
  })

  test.each(LOOKS)('%s neighbours show past the edge the browser swipes from', (look) => {
    const middle = card(look, 0)
    const before = left(middle) - Math.max(left(card(look, -1)), SwipeConst.EdgeGuardPx)
    const after = WIDTH - SwipeConst.EdgeGuardPx - left(card(look, 1))
    expect(before).toBeGreaterThanOrEqual(10)
    expect(after).toBeGreaterThanOrEqual(10)
  })

  test('titles start at the edge a stack shows, and are centred otherwise', () => {
    const middle = card(CardLook.Stacked, 0)
    expect(new CardLayout(BOX, CardLook.Stacked).titlesAtEdge(1)).toBe(1)
    const edge = titlePlace(BOX, middle, 1)
    expect(edge.x).toBeCloseTo(left(middle) + CardConst.TitleIndentPx, 9)
    expect(edge.anchor).toBe(0)
    expect(new CardLayout(BOX, CardLook.Overlap).titlesAtEdge(1)).toBe(0)
    const { x, y, anchor } = titlePlace(BOX, middle, 0)
    expect({ x, anchor }).toEqual({ x: WIDTH / 2, anchor: 0.5 })
    expect(y + CardConst.TitleHeightPx + CardConst.TitleGapPx).toBeCloseTo(top(middle), 9)
  })

  test('titles go from one place to the other with the cards', () => {
    const cards = new CardLayout(BOX, CardLook.SideBySide, CardLook.Stacked)
    expect([0, 0.25, 1].map((morph) => cards.titlesAtEdge(morph))).toEqual([1, 0.75, 0])
    const level = new CardLayout(BOX, CardLook.SideBySide, CardLook.Overlap)
    expect(level.titlesAtEdge(0.5)).toBe(0)
  })

  test('a transform applies under the scale, so the offset is divided by it', () => {
    const placed = { x: 30, y: -60, scale: 0.5, depth: 0, dim: 0 }
    expect(cardTransform(placed)).toBe('translate(60px, -120px)')
  })
})

describe('A handle drag', () => {
  test(
    'shrinks the app with its bottom under the finger, up to the picker’s size',
    each((cards) => {
      const travel = cards.handleTravel
      for (const share of [0.25, 0.5, 1]) {
        const pose = at({ ...cards.handlePose(0, -travel * share, 1, 1) })
        expect(pose.progress).toBeCloseTo(share, 9)
        expect(bottom(cards.place(pose, 1))).toBeCloseTo(BOX.height - travel * share, 9)
      }
      const full = cards.handlePose(0, -travel, 1, 1)
      const beyond = cards.handlePose(0, -travel - 100, 1, 1)
      expect(beyond.progress).toBe(1)
      expect(beyond.y).toBeLessThan(full.y)
      expect(beyond.y).toBeGreaterThan(full.y - 100)
    }),
  )

  test(
    'brings in the app on either side under the finger',
    each((cards) => {
      const pose = cards.handlePose(100, 0, 1, 2)
      expect(pose.slot).toBeCloseTo(1 - 100 / APP_PITCH, 9)
      expect(cards.handlePose(-100, 0, 1, 2).slot).toBeCloseTo(1 + 100 / APP_PITCH, 9)
      const origin = cards.handleOrigin(at(pose), 1, 2)
      expect(origin.x).toBeCloseTo(100, 9)
      expect(origin.y).toBe(-0)
    }),
  )

  const cards = new CardLayout(BOX, CardLook.Stacked)

  test('rubberbands at both ends of the strip and past the next app', () => {
    const expectRubberband = (dx: number, from: number, last: number, limit: number) => {
      const beyond = Math.abs(cards.handlePose(dx, 0, from, last).slot - limit)
      expect(beyond).toBeGreaterThan(0)
      expect(beyond).toBeLessThan(Math.abs(dx) / APP_PITCH - Math.abs(limit - from))
    }
    expectRubberband(100, 0, 0, 0)
    expectRubberband(-100, 0, 0, 0)
    expectRubberband(100, 0, 2, 0)
    expectRubberband(-100, 2, 2, 2)
    expectRubberband(1.5 * APP_PITCH, 3, 4, 2)
    expectRubberband(-1.5 * APP_PITCH, 3, 8, 4)
  })

  test('found from the pose it drew goes on from there, rubberband and all', () => {
    const drags = [
      { dx: 100, dy: 0, from: 1, last: 2 },
      { dx: -100, dy: 80, from: 2, last: 2 },
      { dx: 260, dy: 0, from: 0, last: 2 },
      { dx: 1.5 * APP_PITCH, dy: -40, from: 3, last: 4 },
      { dx: -1.5 * APP_PITCH, dy: 0, from: 3, last: 8 },
    ]
    for (const { dx, dy, from, last } of drags) {
      const origin = cards.handleOrigin(at(cards.handlePose(dx, dy, from, last)), from, last)
      expect(origin.x).toBeCloseTo(dx, 6)
      expect(origin.y).toBeCloseTo(dy, 6)
    }
  })
})

describe('A fitted picker gap', () => {
  const side = CardLook.SideBySide
  const layout = (gap: number) => new CardLayout(BOX, side, side, gap)

  test('both neighbours expose six pixels past the browser guard with a 12 px gap', () => {
    const cards = layout(12)
    const middle = cards.place(PICKER, 0)
    const before = cards.place(PICKER, -1)
    const after = cards.place(PICKER, 1)
    expect(left(middle) - right(before)).toBeCloseTo(12)
    expect(left(after) - right(middle)).toBeCloseTo(12)
    expect(right(before) - SwipeConst.EdgeGuardPx).toBeCloseTo(6)
    expect(WIDTH - left(after) - SwipeConst.EdgeGuardPx).toBeCloseTo(6)
    expect(cards.pitch(PICKER)).toBeCloseTo(after.x)
    expect(cards.pitch(at({}))).toBe(APP_PITCH)
    expect(cards.pitch({ ...PICKER, zoom: 1 })).toBe(cards.rearrangePitch)
  })

  test.each([Number.NaN, Infinity, -Infinity, -314, -315, 18, 19])(
    'uses the preset when %p would lose the pitch or a neighbour',
    (gap) => {
      const preset = new CardLayout(BOX, side)
      expect(layout(gap).pitch(PICKER)).toBe(preset.pitch(PICKER))
    },
  )

  test('a subpixel pitch cannot hide the focused card behind the action', () => {
    const cards = layout(-313.995)
    const focused = { ...PICKER, slot: 1 }
    expect(drawn(cards, focused, 2)).toContain(1)
    expect(showing(cards, focused, 2)[1]!).toBeGreaterThanOrEqual(1)
    expect(cards.pitch(focused)).toBe(new CardLayout(BOX, side).pitch(focused))
  })

  test('uses the actual space beside a height-limited card and accepts overlap', () => {
    const short = new CardLayout({ ...BOX, height: 200 }, side, side, 24)
    expect(short.pitch(PICKER) - WIDTH * short.pickerScale).toBeCloseTo(24)
    expect(layout(-12).pitch(PICKER)).toBeCloseTo(302)
  })

  test('fits both ends of a look change independently', () => {
    // At 16 px the stack loses the right neighbour but Side by Side keeps it.
    const cards = new CardLayout(BOX, side, CardLook.Stacked, 16)
    const stack = new CardLayout(BOX, CardLook.Stacked)
    const start = { ...PICKER, morph: 0 }
    expect(cards.pitch(start)).toBe(stack.pitch(PICKER))
    expect(cards.place(start, -1)).toEqual(stack.place(PICKER, -1))
    expect(cards.pitch(PICKER)).toBeCloseTo(330)
    expect(cards.pitch({ ...PICKER, morph: 0.5 })).toBeCloseTo((330 + stack.pitch(PICKER)) / 2)
  })

  test('a tucked pitch may equal the step between deeper cards, never fall below it', () => {
    const stacked = CardLook.Stacked
    const fitted = (width: number) => new CardLayout({ ...BOX, width }, stacked, stacked, -245)
    expect(fitted(390).pitch(PICKER)).toBeCloseTo(75)
    expect(fitted(327).pitch(PICKER)).toBeCloseTo(12)
    // A pitch of 5 is positive, but would reverse the second and third cards.
    const narrow = fitted(320)
    expect(narrow.pitch(PICKER)).toBe(new CardLayout(narrow.box, stacked).pitch(PICKER))
    const edges = [0, -1, -2, -3].map((slot) => {
      const { x, scale } = narrow.place(PICKER, slot)
      return x - (narrow.box.width * scale) / 2
    })
    expect(edges).toEqual(edges.toSorted((a, b) => b - a))
  })
})
