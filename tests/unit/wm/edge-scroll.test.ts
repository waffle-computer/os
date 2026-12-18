import { describe, expect, test } from 'bun:test'
import { SwipeConst } from '../../../src/wm/sensors/swipe'
import { EdgeScroll, EdgeScrollConst } from '../../../src/wm/view/edge-scroll'

const WIDTH = 390
const EDGE = WIDTH / 2
const ZONE = WIDTH * EdgeScrollConst.Zone
const SECOND = 1000

/** How many cards go by in `ms`, drawn every `frameMs`. */
function scrolled(edges: EdgeScroll, ms: number, frameMs: number): number {
  let cards = 0
  for (let i = 0; i < Math.round(ms / frameMs); i++) cards += edges.step(frameMs)
  return cards
}

/** A finger that went from the middle of the screen to `x`. */
function dragged(x: number): EdgeScroll {
  const edges = new EdgeScroll(WIDTH, 0)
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
    const edges = new EdgeScroll(WIDTH, EDGE - 10)
    expect(scrolled(edges, SECOND, 16)).toBe(0)
    // Away from the edge and back is toward it, whatever the distance from the start.
    edges.move(EDGE - 10 - SwipeConst.AxisIntentPx)
    expect(edges.side).toBe(0)
    edges.move(EDGE - 10)
    expect(edges.side).toBe(1)
    expect(scrolled(edges, SECOND, 16)).toBeGreaterThan(0)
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
