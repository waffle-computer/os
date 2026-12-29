import { describe, expect, test } from 'bun:test'
import {
  ArrangeResultKind,
  DEFAULT_VIEWPORT,
  DestinationKind,
  Direction,
  LayoutMode,
  MAIN_OUTPUT,
  Refusal,
  Region,
  ResizeEdge,
  SplitAxis,
  WindowStateKey,
  WmCommandKind,
  type ArrangeCommand,
  type ArrangeResult,
  type DirectionValue,
  type LayoutModeValue,
  type RefusalValue,
  type RegionValue,
  type SplitAxisValue,
} from '../../../src/wm'
import { addWayland, createEngine, MOBILE_VIEWPORT, rectOf, type EngineHarness } from './harness'

const SIZE = { width: 400, height: 300 }
const { Left, Right, Up, Down } = Direction

const step = (id: string, direction: DirectionValue): ArrangeCommand => ({
  kind: WmCommandKind.Step,
  id,
  direction,
})
const beside = (id: string, windowId: string, side: DirectionValue): ArrangeCommand => ({
  kind: WmCommandKind.Place,
  id,
  to: { kind: DestinationKind.Beside, windowId, side },
})
const placeIn = (id: string, region: RegionValue): ArrangeCommand => ({
  kind: WmCommandKind.Place,
  id,
  to: { kind: DestinationKind.Region, region },
})
const at = (id: string, x: number, y: number): ArrangeCommand => ({
  kind: WmCommandKind.Place,
  id,
  to: { kind: DestinationKind.Position, x, y },
})
const swap = (id: string, other: string): ArrangeCommand => ({
  kind: WmCommandKind.Swap,
  id,
  other,
})
const size = (id: string, axis: SplitAxisValue, delta: -1 | 1): ArrangeCommand => ({
  kind: WmCommandKind.Size,
  id,
  axis,
  delta,
})

/** Windows opened in order, so the last has focus. */
function open(layout: LayoutModeValue, ...ids: string[]): EngineHarness {
  const h = createEngine({ layout })
  for (const id of ids) h.engine.run([addWayland(id, SIZE)])
  return h
}

/** Runs `command` alone. `check` must have said what comes of it, and a refusal changes nothing. */
function run(h: EngineHarness, command: ArrangeCommand): ArrangeResult {
  const expected = h.engine.check(command)
  const frame = h.engine.frame.get()
  const { focusedId } = h.engine
  h.log.order.length = 0
  h.log.reports.length = 0
  h.engine.run([command])
  expect(h.log.reports).toHaveLength(1)
  const { result, command: reported } = h.log.reports[0]!
  expect(reported).toBe(command)
  expect(result.kind === ArrangeResultKind.Refused ? result.reason : null).toBe(expected)
  // Whoever hears the result sees every other effect done.
  expect(h.log.order.at(-1)).toBe('arranged')
  expect(h.engine.focusedId).toBe(focusedId)
  expect(h.log.order).not.toContain('focusChanged')
  if (expected !== null) {
    expect(h.engine.frame.get()).toBe(frame)
    expect(h.log.order).toEqual(['arranged'])
  }
  return result
}

function refused(reason: RefusalValue): ArrangeResult {
  return { kind: ArrangeResultKind.Refused, reason }
}

function ordered(place: number, count: number): ArrangeResult {
  return { kind: ArrangeResultKind.Ordered, place, count }
}

function focus(h: EngineHarness, id: string): void {
  h.engine.run([{ kind: WmCommandKind.Focus, id }])
}

/** One of every command, for a window `id` with an `other` beside it. */
function every(id: string, other: string): ArrangeCommand[] {
  return [
    ...Object.values(Direction).map((direction) => step(id, direction)),
    ...Object.values(Direction).map((side) => beside(id, other, side)),
    ...Object.values(Region).map((region) => placeIn(id, region)),
    at(id, 10, 20),
    swap(id, other),
    ...Object.values(SplitAxis).flatMap((axis) => [size(id, axis, -1), size(id, axis, 1)]),
  ]
}

/** What a row of windows makes of a move, in Scrolling and on a phone alike. */
function rowsAnswer(create: () => EngineHarness): void {
  test('a step trades places with the next window that way, up to the ends', () => {
    const h = create()
    expect(run(h, step('b', Left))).toEqual(ordered(1, 4))
    expect(h.engine.windowIds).toEqual(['b', 'a', 'c', 'd'])
    expect(run(h, step('b', Left))).toEqual(refused(Refusal.NothingThere))
    expect(run(h, step('c', Right))).toEqual(ordered(4, 4))
    expect(h.engine.windowIds).toEqual(['b', 'a', 'd', 'c'])
    expect(run(h, step('c', Right))).toEqual(refused(Refusal.NothingThere))
  })

  test('a window goes before or after another', () => {
    const moves = [
      { command: beside('a', 'c', Left), order: ['b', 'a', 'c', 'd'], place: 2 },
      { command: beside('a', 'c', Right), order: ['b', 'c', 'a', 'd'], place: 3 },
      { command: beside('a', 'd', Right), order: ['b', 'c', 'd', 'a'], place: 4 },
      { command: beside('d', 'a', Left), order: ['d', 'a', 'b', 'c'], place: 1 },
      { command: beside('c', 'a', Right), order: ['a', 'c', 'b', 'd'], place: 2 },
    ]
    for (const { command, order, place } of moves) {
      const h = create()
      expect(run(h, command)).toEqual(ordered(place, 4))
      expect(h.engine.windowIds).toEqual(order)
    }
  })

  test('successive commands in one pass keep a minimized sibling in its slot', () => {
    const h = create()
    h.engine.run([
      { kind: WmCommandKind.ToggleState, id: 'b', state: WindowStateKey.Minimized },
      swap('a', 'd'),
      step('a', Left),
    ])
    expect(h.engine.windowIds).toEqual(['d', 'b', 'a', 'c'])
    expect(h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.windowIds).toEqual(['d', 'a', 'c'])
  })

  test('two windows trade places', () => {
    const h = create()
    expect(run(h, swap('a', 'd'))).toEqual({ kind: ArrangeResultKind.Swapped, other: 'd' })
    expect(h.engine.windowIds).toEqual(['d', 'b', 'c', 'a'])
  })

  test('a place it already has, and one above, below or of the desktop, are refused', () => {
    const h = create()
    expect(run(h, beside('a', 'b', Left))).toEqual(refused(Refusal.AlreadyThere))
    expect(run(h, beside('b', 'a', Right))).toEqual(refused(Refusal.AlreadyThere))
    expect(run(h, beside('a', 'a', Left))).toEqual(refused(Refusal.AlreadyThere))
    expect(run(h, swap('a', 'a'))).toEqual(refused(Refusal.AlreadyThere))
    const wrong = [
      step('a', Up),
      step('a', Down),
      beside('a', 'c', Up),
      placeIn('a', Region.LeftHalf),
      at('a', 10, 20),
      size('a', SplitAxis.Vertical, 1),
    ]
    for (const command of wrong) expect(run(h, command)).toEqual(refused(Refusal.WrongLayout))
  })
}

describe('Arranging in Scrolling', () => {
  rowsAnswer(() => open(LayoutMode.Scrolling, 'a', 'b', 'c', 'd'))

  test('a size steps through the column widths and stops at both ends', () => {
    const h = open(LayoutMode.Scrolling, 'a', 'b')
    const sized = (share: number): ArrangeResult => ({
      kind: ArrangeResultKind.Sized,
      axis: SplitAxis.Horizontal,
      share,
    })
    const start = h.engine.frame.get().windows.get('a')!.rect.width
    while (h.engine.check(size('a', SplitAxis.Horizontal, -1)) === null) {
      run(h, size('a', SplitAxis.Horizontal, -1))
    }
    for (const share of [0.5, 0.67, 1]) {
      expect(run(h, size('a', SplitAxis.Horizontal, 1))).toEqual(sized(share))
    }
    expect(run(h, size('a', SplitAxis.Horizontal, 1))).toEqual(refused(Refusal.AtLimit))
    expect(rectOf(h, 'a')!.width).toBe(DEFAULT_VIEWPORT.width - 24)
    // The client hears its new width, and its neighbour keeps the one it has.
    expect(h.log.configures.filter(({ id }) => id === 'a').at(-1)!.width).toBe(1256)
    expect(rectOf(h, 'b')!.width).toBe(start)
  })

  test('a size skips widths that a narrow desktop makes the same', () => {
    const viewport = { ...DEFAULT_VIEWPORT, width: 440 }
    const h = createEngine({ layout: LayoutMode.Scrolling, viewport })
    h.engine.run([addWayland('a', SIZE), addWayland('b', SIZE)])
    // 35 and 50 % are both less than a column can be.
    expect(rectOf(h, 'a')!.width).toBe(240)
    expect(run(h, size('a', SplitAxis.Horizontal, -1))).toEqual(refused(Refusal.AtLimit))
    run(h, size('a', SplitAxis.Horizontal, 1))
    expect(rectOf(h, 'a')!.width).toBe(279)
    run(h, size('a', SplitAxis.Horizontal, -1))
    expect(rectOf(h, 'a')!.width).toBe(240)
  })

  test('the strip stays on the focused column wherever it goes', () => {
    const h = open(LayoutMode.Scrolling, 'a', 'b', 'c', 'd')
    const scroll = () => h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.scrollLeft!
    const end = scroll()
    while (h.engine.check(step('d', Left)) === null) run(h, step('d', Left))
    expect(h.engine.windowIds[0]).toBe('d')
    expect(scroll()).toBe(0)
    expect(end).toBeGreaterThan(0)
  })
})

describe('Arranging in Tiling', () => {
  /** `a` is the left half, `b` the top right quarter and `c` the bottom right one. */
  const tiled = () => open(LayoutMode.Tiling, 'a', 'b', 'c')
  const centreOf = (h: EngineHarness, id: string) => {
    const { x, y, width, height } = rectOf(h, id)!
    return { x: x + width / 2, y: y + height / 2 }
  }

  test('a step swaps with the tile that way, the last used of several', () => {
    const h = tiled()
    const [a, b, c] = [rectOf(h, 'a'), rectOf(h, 'b'), rectOf(h, 'c')]
    expect(run(h, step('a', Right))).toEqual({ kind: ArrangeResultKind.Swapped, other: 'c' })
    expect(rectOf(h, 'a')).toEqual(c!)
    expect(rectOf(h, 'c')).toEqual(a!)
    run(h, step('a', Left))
    focus(h, 'b')
    expect(run(h, step('a', Right))).toEqual({ kind: ArrangeResultKind.Swapped, other: 'b' })
    expect(rectOf(h, 'a')).toEqual(b!)
    expect(run(h, step('a', Down))).toEqual({ kind: ArrangeResultKind.Swapped, other: 'c' })
    expect(run(h, step('a', Down))).toEqual(refused(Refusal.NothingThere))
    expect(run(h, step('a', Right))).toEqual(refused(Refusal.NothingThere))
    // The tree has the places here, not window order.
    expect(h.engine.windowIds).toEqual(['a', 'b', 'c'])
  })

  test('a window takes a side of another tile', () => {
    for (const side of Object.values(Direction)) {
      const h = tiled()
      const tile = rectOf(h, 'a')!
      const result = run(h, beside('c', 'a', side))
      expect(result).toEqual({ kind: ArrangeResultKind.Beside, other: 'a', side })
      const [c, a] = [centreOf(h, 'c'), centreOf(h, 'a')]
      expect(Math.sign(c.x - a.x)).toBe(side === Left ? -1 : Number(side === Right))
      expect(Math.sign(c.y - a.y)).toBe(side === Up ? -1 : Number(side === Down))
      // They share what `a` had, and `b` has the room `c` left.
      const upright = side === Left || side === Right
      const edge = upright ? 'width' : 'height'
      expect(rectOf(h, 'c')![edge] + rectOf(h, 'a')![edge] + 12).toBe(tile[edge])
      expect(rectOf(h, 'b')!.height).toBe(tile.height)
    }
  })

  test('quarters and thirds cannot split the root of the tile tree', () => {
    const h = open(LayoutMode.Tiling, 'a', 'b')
    for (const region of [Region.TopLeftQuarter, Region.RightThird]) {
      expect(run(h, placeIn('a', region))).toEqual(refused(Refusal.WrongLayout))
    }
  })

  test('a window takes half of the desktop', () => {
    const halves = [
      { region: Region.LeftHalf, rect: { x: 12, y: 12, width: 622, height: 696 } },
      { region: Region.RightHalf, rect: { x: 646, y: 12, width: 622, height: 696 } },
      { region: Region.TopHalf, rect: { x: 12, y: 12, width: 1256, height: 342 } },
      { region: Region.BottomHalf, rect: { x: 12, y: 366, width: 1256, height: 342 } },
    ]
    for (const { region, rect } of halves) {
      const h = tiled()
      expect(run(h, placeIn('c', region))).toEqual({ kind: ArrangeResultKind.Region, region })
      expect(rectOf(h, 'c')).toEqual(rect)
      expect(run(h, placeIn('c', region))).toEqual(refused(Refusal.AlreadyThere))
    }
  })

  test('a window alone has nothing to share the desktop with', () => {
    const h = open(LayoutMode.Tiling, 'a')
    expect(run(h, placeIn('a', Region.LeftHalf))).toEqual(refused(Refusal.NothingThere))
    expect(run(h, step('a', Left))).toEqual(refused(Refusal.NothingThere))
    expect(run(h, size('a', SplitAxis.Horizontal, 1))).toEqual(refused(Refusal.AtLimit))
  })

  test('two tiles swap, and a swap back is the tree there was', () => {
    const h = tiled()
    const before = h.engine.serialize().outputs
    const [a, b] = [rectOf(h, 'a'), rectOf(h, 'b')]
    expect(run(h, swap('a', 'b'))).toEqual({ kind: ArrangeResultKind.Swapped, other: 'b' })
    expect(rectOf(h, 'b')).toEqual(a!)
    expect(rectOf(h, 'a')).toEqual(b!)
    run(h, swap('a', 'b'))
    expect(h.engine.serialize().outputs).toEqual(before)
  })

  test('a size moves the nearest divider by a twentieth, whichever side the window is on', () => {
    const h = tiled()
    const width = () => rectOf(h, 'a')!.width
    const result = run(h, size('a', SplitAxis.Horizontal, 1))
    expect(result.kind).toBe(ArrangeResultKind.Sized)
    expect(width()).toBe(684)
    // `c` grows into `a` again: the same divider, from its other side.
    run(h, size('c', SplitAxis.Horizontal, 1))
    expect(width()).toBe(622)
    run(h, size('c', SplitAxis.Vertical, 1))
    expect(rectOf(h, 'c')!.height).toBe(376)
    expect(rectOf(h, 'b')!.height).toBe(308)
    expect(width()).toBe(622)
    expect(run(h, size('a', SplitAxis.Vertical, 1))).toEqual(refused(Refusal.AtLimit))
  })

  test('no divider leaves a tile smaller than 240 × 120 px', () => {
    const h = tiled()
    run(h, beside('c', 'b', Right))
    while (h.engine.check(size('a', SplitAxis.Horizontal, 1)) === null) {
      run(h, size('a', SplitAxis.Horizontal, 1))
    }
    const [b, c] = [rectOf(h, 'b')!.width, rectOf(h, 'c')!.width]
    expect(Math.min(b, c)).toBeGreaterThanOrEqual(240)
    expect(Math.min(b, c)).toBeLessThan(242)

    const tall = tiled()
    while (tall.engine.check(size('b', SplitAxis.Vertical, 1)) === null) {
      run(tall, size('b', SplitAxis.Vertical, 1))
    }
    expect(rectOf(tall, 'c')!.height).toBeGreaterThanOrEqual(120)
    expect(rectOf(tall, 'c')!.height).toBeLessThan(155)
  })

  test('a divider less than a pixel from its limit has nowhere to go', () => {
    const h = open(LayoutMode.Tiling, 'a', 'b')
    const narrower = size('a', SplitAxis.Horizontal, -1)
    while (h.engine.check(narrower) === null) run(h, narrower)
    expect(rectOf(h, 'a')!.width).toBe(240)
    // The wider desktop's limit is a smaller share of it: less, but by no whole pixel.
    const viewport = { ...DEFAULT_VIEWPORT, width: DEFAULT_VIEWPORT.width + 1 }
    h.engine.run([{ kind: WmCommandKind.SetViewport, output: MAIN_OUTPUT, viewport }])
    expect(rectOf(h, 'a')!.width).toBe(240)
    expect(run(h, narrower)).toEqual(refused(Refusal.AtLimit))
    expect(run(h, size('b', SplitAxis.Horizontal, 1))).toEqual(refused(Refusal.AtLimit))
    expect(run(h, size('a', SplitAxis.Horizontal, 1)).kind).toBe(ArrangeResultKind.Sized)
  })

  test('tiles that have no more room than that stay as they are', () => {
    const h = createEngine({
      layout: LayoutMode.Tiling,
      viewport: { ...DEFAULT_VIEWPORT, width: 400 },
    })
    h.engine.run([addWayland('a', SIZE), addWayland('b', SIZE)])
    run(h, placeIn('b', Region.RightHalf))
    expect(rectOf(h, 'a')!.width).toBeLessThan(240)
    expect(run(h, size('a', SplitAxis.Horizontal, 1))).toEqual(refused(Refusal.AtLimit))
    expect(run(h, size('a', SplitAxis.Horizontal, -1))).toEqual(refused(Refusal.AtLimit))
  })
})

describe('Arranging in Floating', () => {
  test('a step moves the window a fixed way, until its title bar would leave', () => {
    const h = open(LayoutMode.Floating, 'a')
    const start = rectOf(h, 'a')!
    const moves = [
      { direction: Left, x: start.x - 64, y: start.y },
      { direction: Up, x: start.x - 64, y: start.y - 64 },
      { direction: Right, x: start.x, y: start.y - 64 },
      { direction: Down, x: start.x, y: start.y },
    ]
    for (const { direction, x, y } of moves) {
      const result = run(h, step('a', direction))
      expect(result).toEqual({ kind: ArrangeResultKind.Moved, direction })
      expect(rectOf(h, 'a')).toEqual({ ...start, x, y })
    }
    expect(h.log.configures.filter(({ force }) => !force).length).toBeLessThanOrEqual(1)
    while (h.engine.check(step('a', Up)) === null) run(h, step('a', Up))
    expect(rectOf(h, 'a')!.y).toBe(0)
    expect(run(h, step('a', Up))).toEqual(refused(Refusal.AtLimit))
  })

  test('a window goes to a point, as near as its title bar stays within reach', () => {
    const h = open(LayoutMode.Floating, 'a')
    const start = rectOf(h, 'a')!
    const moved = { kind: ArrangeResultKind.Moved, direction: null }
    expect(run(h, at('a', 100.4, 50.6))).toEqual(moved)
    expect(rectOf(h, 'a')).toEqual({ ...start, x: 100, y: 51 })
    expect(run(h, at('a', 100, 51))).toEqual(refused(Refusal.AlreadyThere))
    expect(run(h, at('a', -5000, -5000))).toEqual(moved)
    expect(rectOf(h, 'a')).toEqual({ ...start, x: 80 - start.width, y: 0 })
    // It is drawn there already, however far out the point is.
    expect(run(h, at('a', -9000, -10))).toEqual(refused(Refusal.AlreadyThere))
  })

  test('a size moves the right or the bottom edge, up to the desktop’s', () => {
    const h = open(LayoutMode.Floating, 'a')
    const start = rectOf(h, 'a')!
    run(h, size('a', SplitAxis.Horizontal, 1))
    expect(h.log.configures.at(-1)!.width).toBe(start.width + 64)
    run(h, size('a', SplitAxis.Vertical, -1))
    expect(rectOf(h, 'a')).toMatchObject({ x: start.x, y: start.y })
    const asked = () => h.log.configures.findLast(({ id }) => id === 'a')!
    expect(asked()).toMatchObject({ width: start.width + 64, height: start.height - 32 - 64 })
    while (h.engine.check(size('a', SplitAxis.Horizontal, 1)) === null) {
      run(h, size('a', SplitAxis.Horizontal, 1))
    }
    expect(start.x + asked().width).toBe(DEFAULT_VIEWPORT.width)
  })

  test('a size stops at the window’s own limits', () => {
    const h = createEngine()
    const contentConstraints = { minWidth: 400, maxWidth: 450 }
    h.engine.run([addWayland('a', SIZE, { contentConstraints })])
    expect(run(h, size('a', SplitAxis.Horizontal, -1))).toEqual(refused(Refusal.AtLimit))
    run(h, size('a', SplitAxis.Horizontal, 1))
    expect(h.log.configures.at(-1)!.width).toBe(450)
    expect(run(h, size('a', SplitAxis.Horizontal, 1))).toEqual(refused(Refusal.AtLimit))
  })

  test('windows overlap, so none has a place beside another', () => {
    const h = open(LayoutMode.Floating, 'a', 'b')
    for (const command of [beside('a', 'b', Left), swap('a', 'b')]) {
      expect(run(h, command)).toEqual(refused(Refusal.WrongLayout))
    }
  })

  test('a step ends a resize of that window where the step puts it', () => {
    const h = open(LayoutMode.Floating, 'a')
    const { x } = rectOf(h, 'a')!
    h.engine.run([{ kind: WmCommandKind.BeginResize, id: 'a', edge: ResizeEdge.Right }])
    expect(h.engine.interacting).toBe(true)
    run(h, step('a', Left))
    expect(h.engine.interacting).toBe(false)
    expect(rectOf(h, 'a')!.x).toBe(x - 64)
  })
})

describe('Arranging on a phone', () => {
  const phone = () => {
    const h = createEngine({ viewport: MOBILE_VIEWPORT })
    for (const id of ['a', 'b', 'c', 'd']) h.engine.run([addWayland(id, SIZE)])
    return h
  }
  rowsAnswer(phone)

  test('an app fills the screen, so it has no size to change and may be maximized', () => {
    const h = phone()
    expect(run(h, size('a', SplitAxis.Horizontal, 1))).toEqual(refused(Refusal.WrongLayout))
    h.engine.run([{ kind: WmCommandKind.ToggleState, id: 'd', state: WindowStateKey.Maximized }])
    expect(run(h, step('d', Left))).toEqual(ordered(3, 4))
  })
})

describe('When nothing can be arranged', () => {
  const fill = (id: string, state: 'maximized' | 'fullscreen') => ({
    kind: WmCommandKind.ToggleState,
    id,
    state,
  })

  test('a filled window covers the others in Scrolling and Tiling', () => {
    for (const layout of [LayoutMode.Scrolling, LayoutMode.Tiling]) {
      for (const state of [WindowStateKey.Maximized, WindowStateKey.Fullscreen]) {
        const h = open(layout, 'a', 'b', 'c')
        h.engine.run([fill('b', state)])
        for (const command of every('a', 'c').concat(every('b', 'a'))) {
          expect(run(h, command)).toEqual(refused(Refusal.Filled))
        }
      }
    }
  })

  test('in Floating only the filled window itself is refused', () => {
    const h = open(LayoutMode.Floating, 'a', 'b')
    h.engine.run([fill('b', WindowStateKey.Maximized)])
    expect(run(h, step('b', Left))).toEqual(refused(Refusal.Filled))
    expect(run(h, placeIn('b', Region.LeftThird))).toEqual(refused(Refusal.Filled))
    expect(run(h, size('b', SplitAxis.Horizontal, 1))).toEqual(refused(Refusal.Filled))
    expect(run(h, step('a', Left)).kind).toBe(ArrangeResultKind.Moved)
  })

  test('arrangement commands cannot move or restore a minimized window', () => {
    const h = open(LayoutMode.Scrolling, 'a', 'b')
    h.engine.run([{ kind: WmCommandKind.ToggleState, id: 'a', state: WindowStateKey.Minimized }])
    for (const command of every('a', 'b')) {
      expect(run(h, command)).toEqual(refused(Refusal.Closed))
    }
  })

  test('a window that is not there, or beside one that is not, is refused', () => {
    for (const layout of Object.values(LayoutMode)) {
      const h = open(layout, 'a', 'b')
      for (const command of every('gone', 'a')) {
        expect(run(h, command)).toEqual(refused(Refusal.Closed))
      }
      for (const command of [beside('a', 'gone', Left), swap('a', 'gone')]) {
        expect(run(h, command)).toEqual(refused(Refusal.Closed))
      }
    }
  })
})

describe('check', () => {
  test('agrees with run for every command in every layout', () => {
    for (const layout of Object.values(LayoutMode)) {
      for (const viewport of [DEFAULT_VIEWPORT, MOBILE_VIEWPORT]) {
        const h = createEngine({ layout, viewport })
        for (const id of ['a', 'b', 'c']) h.engine.run([addWayland(id, SIZE)])
        for (const command of every('a', 'c').concat(every('b', 'a'), every('c', 'b'))) {
          run(h, command)
        }
      }
    }
  })

  /** Takes `a` as far as it goes in steps of `delta`, each of which must change its width. */
  function sizeToLimit(h: EngineHarness, delta: -1 | 1): void {
    const command = size('a', SplitAxis.Horizontal, delta)
    while (h.engine.check(command) === null) {
      const before = rectOf(h, 'a')!.width
      run(h, command)
      expect(Math.sign(rectOf(h, 'a')!.width - before)).toBe(delta)
    }
  }

  test('a size that is not refused shows, on a desktop of any width', () => {
    for (const layout of [LayoutMode.Scrolling, LayoutMode.Tiling]) {
      for (let width = 300; width < 1300; width += 7) {
        const h = createEngine({ layout, viewport: { ...DEFAULT_VIEWPORT, width } })
        for (const id of ['a', 'b', 'c']) h.engine.run([addWayland(id, SIZE)])
        for (const delta of [-1, 1, -1] as const) sizeToLimit(h, delta)
      }
    }
  })

  test('changes nothing itself', () => {
    for (const layout of Object.values(LayoutMode)) {
      const h = open(layout, 'a', 'b')
      const frame = h.engine.frame.get()
      const saved = JSON.stringify(h.engine.serialize())
      h.log.order.length = 0
      for (const command of every('a', 'b')) h.engine.check(command)
      h.engine.run([])
      expect(h.engine.frame.get()).toBe(frame)
      expect(JSON.stringify(h.engine.serialize())).toBe(saved)
      expect(h.log.order).toEqual([])
    }
  })

  test('a window opened in the same run can be arranged, or is refused, without a trace', () => {
    for (const layout of Object.values(LayoutMode)) {
      const h = createEngine({ layout })
      h.engine.run([addWayland('a', SIZE), addWayland('b', SIZE), step('b', Left)])
      expect(h.log.reports).toHaveLength(1)
      const { x, y, width, height } = rectOf(h, 'b')!
      for (const value of [x, y, width, height]) expect(Number.isFinite(value)).toBe(true)
    }
  })
})
