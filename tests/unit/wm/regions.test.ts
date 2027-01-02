import { describe, expect, test } from 'bun:test'
import {
  ArrangeResultKind,
  DEFAULT_VIEWPORT,
  DestinationKind,
  LayoutMode,
  Refusal,
  Region,
  WmCommandKind,
  type PlaceCommand,
  type RegionValue,
} from '../../../src/wm'
import { dropAt } from '../../../src/wm/engine/drop'
import { addTerminal, addWayland, commitSize, createEngine, rectOf } from './harness'

// The work area starts at (19, 23) and measures 1001 by 701.
const viewport = {
  ...DEFAULT_VIEWPORT,
  width: 1033,
  height: 803,
  safeLeft: 19,
  safeRight: 13,
  safeTop: 23,
  safeBottom: 15,
  keyboardInsetBottom: 64,
}
const id = 'window'
const place = (region: RegionValue): PlaceCommand => ({
  kind: WmCommandKind.Place,
  id,
  to: { kind: DestinationKind.Region, region },
})

describe('Floating regions', () => {
  test.each([
    [Region.LeftHalf, 21, 240, 19, 23, 501, 701],
    [Region.RightHalf, 1020, 310, 520, 23, 500, 701],
    [Region.TopHalf, 420, 22, 19, 23, 1001, 351],
    [Region.BottomHalf, 560, 721, 19, 374, 1001, 350],
    [Region.TopLeftQuarter, 20, 60, 19, 23, 501, 351],
    [Region.TopRightQuarter, 1018, 25, 520, 23, 500, 351],
    [Region.BottomLeftQuarter, 18, 724, 19, 374, 501, 350],
    [Region.BottomRightQuarter, 980, 723, 520, 374, 500, 350],
  ] as const)(
    '%s uses the pointer and previews exactly where it lands',
    (region, px, py, x, y, width, height) => {
      const h = createEngine({ viewport, layout: LayoutMode.Floating })
      h.engine.run([addTerminal(id)])
      const before = h.engine.frame.get()
      const drop = dropAt(before, {
        id,
        pointer: { x: px, y: py },
        corner: { x: px - 180, y: py - 22 },
      })!
      expect(drop).toEqual({ command: place(region), hint: { x, y, width, height } })
      expect(h.engine.check(drop.command)).toBeNull()
      expect(h.engine.frame.get()).toBe(before)
      h.engine.run([drop.command])
      expect(rectOf(h, id)).toEqual(drop.hint!)
      expect(h.log.reports[0]?.result).toEqual({ kind: ArrangeResultKind.Region, region })
      expect(h.engine.check(place(region))).toBe(Refusal.AlreadyThere)
    },
  )

  test('the three named columns meet on an odd-sized work area', () => {
    const h = createEngine({ viewport })
    h.engine.run([addTerminal(id)])
    for (const [region, x, width] of [
      [Region.LeftThird, 19, 334],
      [Region.CenterThird, 353, 333],
      [Region.RightThird, 686, 334],
    ] as const) {
      h.engine.run([place(region)])
      expect(rectOf(h, id)).toEqual({ x, y: 23, width, height: 701 })
    }
  })

  test('the hint and configure honor client limits, including the title at the bottom edge', () => {
    const h = createEngine({ viewport })
    const contentConstraints = { minWidth: 550, maxHeight: 240 }
    h.engine.run([addWayland(id, { width: 600, height: 220 }, { contentConstraints })])
    const pointer = { x: 1018, y: 722 }
    const drop = dropAt(h.engine.frame.get(), { id, pointer, corner: pointer })!
    expect(drop.hint).toEqual({ x: 470, y: 452, width: 550, height: 272 })
    h.engine.run([drop.command])
    expect(h.log.configures.at(-1)).toMatchObject({ id, width: 550, height: 240 })
    expect(h.engine.check(drop.command)).toBe(Refusal.AlreadyThere)
    commitSize(h, id, 550, 240)
    expect(rectOf(h, id)).toEqual(drop.hint!)
  })
})
