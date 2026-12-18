import { describe, expect, test } from 'bun:test'
import { SwipeConst } from '../../../src/wm/sensors/swipe'
import { cardPitch } from '../../../src/wm/view/cards'
import { cardZones, EdgeScroll, EdgeScrollConst } from '../../../src/wm/view/edge-scroll'

const WIDTH = 390
const EDGE = WIDTH / 2
const PITCH = cardPitch(WIDTH, { progress: 1, zoom: 1 })
/** Where the zones start for a card taken by its middle, in the middle of the screen. */
const START = PITCH + SwipeConst.AxisIntentPx
const ZONE = EDGE - START
const SECOND = 1000

/** How many cards go by in `ms`, drawn every `frameMs`. */
function scrolled(edges: EdgeScroll, ms: number, frameMs: number): number {
  let cards = 0
  for (let i = 0; i < Math.round(ms / frameMs); i++) cards += edges.step(frameMs)
  return cards
}

/** A finger that took a card `from` px from the middle of a screen `width` px wide, and went to `x`. */
function dragged(x: number, from = 0, width = WIDTH): EdgeScroll {
  const zones = cardZones(width, cardPitch(width, { progress: 1, zoom: 1 }))
  const edges = new EdgeScroll(width, from, zones)
  edges.move(x)
  return edges
}

describe('Edge scrolling', () => {
  test('starts after a delay, and is fastest right on the edge', () => {
    const edges = dragged(EDGE)
    expect(edges.side).toBe(1)
    expect(scrolled(edges, EdgeScrollConst.DelayMs, 10)).toBe(0)
    expect(scrolled(edges, SECOND, 10)).toBeCloseTo(EdgeScrollConst.CardsPerSecond, 6)
  })

  test('grows with the square of how deep the finger is, on either side', () => {
    const speed = (x: number) => dragged(x).step(EdgeScrollConst.DelayMs + SECOND)
    const top = EdgeScrollConst.CardsPerSecond
    expect(speed(EDGE - ZONE / 2)).toBeCloseTo(top / 4, 6)
    expect(speed(ZONE / 2 - EDGE)).toBeCloseTo(top / 4, 6)
    expect(speed(EDGE - ZONE - 1)).toBe(0)
    expect(speed(0)).toBe(0)
    expect(dragged(-EDGE).side).toBe(-1)
  })

  test('covers the same distance at 60 and 120 frames a second', () => {
    const at = (hz: number) => scrolled(dragged(EDGE - 20), 2 * SECOND, SECOND / hz)
    expect(at(120)).toBeGreaterThan(1)
    expect(at(120)).toBeCloseTo(at(60), 6)
  })

  test('waits for the finger to move toward the edge it was picked up beside', () => {
    const edges = new EdgeScroll(WIDTH, EDGE - 10, cardZones(WIDTH, PITCH))
    expect(scrolled(edges, SECOND, 16)).toBe(0)
    // Away from the edge and back is toward it, whatever the distance from the start.
    edges.move(EDGE - 10 - SwipeConst.AxisIntentPx)
    expect(edges.side).toBe(0)
    edges.move(EDGE - 10)
    expect(edges.side).toBe(1)
    expect(scrolled(edges, SECOND, 16)).toBeGreaterThan(0)
  })

  test('a finger that moved a card one slot over never scrolls, wherever it holds the card', () => {
    for (const width of [280, 320, 360, 390, 430, 480]) {
      const pitch = cardPitch(width, { progress: 1, zoom: 1 })
      const reach = width / 2 - SwipeConst.EdgeGuardPx
      for (let from = pitch - reach; from <= reach - pitch; from += 4) {
        for (const side of [1, -1]) {
          expect(dragged(from + side * pitch, from, width).step(SECOND)).toBe(0)
        }
      }
    }
  })

  test('both edges scroll, faster the nearer the finger, however the card is held', () => {
    const speed = (x: number, from: number) =>
      dragged(x, from).step(EdgeScrollConst.DelayMs + SECOND)
    const near = EDGE - SwipeConst.EdgeGuardPx / 2
    for (const from of [-EDGE + 40, -60, 0, 60, EDGE - 40]) {
      for (const side of [-1, 1]) {
        expect(speed(side * EDGE, from)).toBeCloseTo(EdgeScrollConst.CardsPerSecond, 6)
        expect(speed(side * near, from)).toBeGreaterThan(0)
        expect(speed(side * near, from)).toBeLessThan(EdgeScrollConst.CardsPerSecond)
      }
    }
  })

  test('waits again each time the finger comes back to the edge', () => {
    const edges = dragged(EDGE)
    scrolled(edges, SECOND, 10)
    edges.move(0)
    expect(edges.step(10)).toBe(0)
    edges.move(EDGE)
    expect(scrolled(edges, EdgeScrollConst.DelayMs, 10)).toBe(0)
    expect(edges.step(10)).toBeGreaterThan(0)
  })
})
