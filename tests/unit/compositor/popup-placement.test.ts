import { describe, expect, test } from 'bun:test'
import {
  NO_RULES,
  placePopup,
  XdgPositionerAnchor,
  XdgPositionerConstraintAdjustment,
  XdgPositionerGravity,
  type PopupRules,
} from '../../../src/compositor'

const Can = XdgPositionerConstraintAdjustment
/** A window at (300, 200) on a page of 1000 by 800, as a popup of it sees that page. */
const PAGE = { x: -300, y: -200, width: 1000, height: 800 }
const BUTTON = { x: 10, y: 20, width: 40, height: 30 }

/** A menu of 100 by 60 under a button, with its left edge at the button's. */
const menu = (rules: Partial<PopupRules> = {}): PopupRules => ({
  ...NO_RULES,
  width: 100,
  height: 60,
  anchorRect: BUTTON,
  anchor: XdgPositionerAnchor.BottomLeft,
  gravity: XdgPositionerGravity.BottomRight,
  ...rules,
})

describe('a popup with room around it', () => {
  const ANYTHING = Object.values(Can).reduce<number>((all, one) => all | one, 0)
  const cases = [
    { name: 'under a button', rules: {}, at: { x: 10, y: 50 } },
    {
      name: 'that is moved by an offset',
      rules: { offsetX: 3, offsetY: -4 },
      at: { x: 13, y: 46 },
    },
    {
      name: 'beside a button',
      rules: { anchor: XdgPositionerAnchor.TopRight },
      at: { x: 50, y: 20 },
    },
    {
      name: 'over the middle of a button',
      rules: { anchor: XdgPositionerAnchor.None, gravity: XdgPositionerGravity.None },
      at: { x: -20, y: 5 },
    },
    {
      name: 'that is left of its window and above it',
      rules: { anchor: XdgPositionerAnchor.TopLeft, gravity: XdgPositionerGravity.TopLeft },
      at: { x: -90, y: -40 },
    },
  ]
  test.each(cases)('$name stays there', ({ rules, at }) => {
    const place = placePopup(menu({ constraintAdjustment: ANYTHING, ...rules }), PAGE)
    expect(place).toEqual({ ...at, width: 100, height: 60 })
  })
})

describe('a popup that reaches over the edge of the page', () => {
  const AT_RIGHT = { ...BUTTON, x: 650 }
  const AT_BOTTOM = { ...BUTTON, y: 560 }
  const place = (rules: Partial<PopupRules>) => placePopup(menu(rules), PAGE)

  test('stays when its client allows nothing else', () => {
    expect(place({ anchorRect: AT_RIGHT })).toEqual({ x: 650, y: 50, width: 100, height: 60 })
  })

  test('flips to the other side of what it opened from', () => {
    const anchor = XdgPositionerAnchor.Right
    const gravity = XdgPositionerGravity.Right
    const right = { anchorRect: AT_RIGHT, anchor, gravity, constraintAdjustment: Can.FlipX }
    expect(place(right)).toMatchObject({ x: 550, y: 5 })
    const down = { anchorRect: AT_BOTTOM, constraintAdjustment: Can.FlipY }
    expect(place(down)).toMatchObject({ x: 10, y: 500 })
  })

  test('flips on each axis by itself', () => {
    const corner = { ...BUTTON, x: 650, y: 560 }
    const both = Can.FlipX | Can.FlipY
    expect(place({ anchorRect: corner, constraintAdjustment: Can.FlipY })).toMatchObject({
      x: 650,
      y: 500,
    })
    expect(place({ anchorRect: corner, constraintAdjustment: both })).toMatchObject({
      x: 590,
      y: 500,
    })
  })

  test('keeps its side when the other one has no room either', () => {
    const wide = {
      width: 900,
      anchor: XdgPositionerAnchor.Right,
      gravity: XdgPositionerGravity.Right,
    }
    expect(place({ ...wide, constraintAdjustment: Can.FlipX })).toMatchObject({ x: 50, width: 900 })
  })

  test('slides just as far as it has to', () => {
    const slide = { constraintAdjustment: Can.SlideX | Can.SlideY }
    expect(place({ ...slide, anchorRect: AT_RIGHT })).toMatchObject({ x: 600, y: 50 })
    expect(place({ ...slide, anchorRect: AT_BOTTOM })).toMatchObject({ x: 10, y: 540 })
    const farLeft = { ...BUTTON, x: -350, y: -300 }
    expect(place({ ...slide, anchorRect: farLeft })).toMatchObject({ x: -300, y: -200 })
  })

  test('is cut where it may be resized', () => {
    const resize = { constraintAdjustment: Can.ResizeX | Can.ResizeY }
    expect(place({ ...resize, anchorRect: AT_RIGHT })).toEqual({
      x: 650,
      y: 50,
      width: 50,
      height: 60,
    })
    const farLeft = { ...BUTTON, x: -350 }
    expect(place({ ...resize, anchorRect: farLeft })).toMatchObject({ x: -300, width: 50 })
  })

  test('keeps its size when no part of it would be left', () => {
    const outside = { anchorRect: { ...BUTTON, x: 900 }, constraintAdjustment: Can.ResizeX }
    expect(place(outside)).toMatchObject({ x: 900, width: 100 })
  })

  test('flips before it slides, and slides before it is cut', () => {
    const all = Can.FlipX | Can.SlideX | Can.ResizeX
    const beside = { anchor: XdgPositionerAnchor.Right, gravity: XdgPositionerGravity.Right }
    expect(place({ ...beside, anchorRect: AT_RIGHT, constraintAdjustment: all })).toMatchObject({
      x: 550,
      width: 100,
    })
    expect(place({ ...beside, width: 900, constraintAdjustment: all })).toMatchObject({
      x: -200,
      width: 900,
    })
    expect(place({ ...beside, width: 1200, constraintAdjustment: all })).toMatchObject({
      x: -300,
      width: 1000,
    })
  })

  test('that is wider than the page shows the end that it opens from', () => {
    const wide = { width: 1200, constraintAdjustment: Can.SlideX, offsetX: -400 }
    expect(place(wide)).toMatchObject({ x: -300 })
    const toTheLeft = { ...wide, gravity: XdgPositionerGravity.BottomLeft, offsetX: 800 }
    expect(place(toTheLeft)).toMatchObject({ x: -500 })
  })
})
