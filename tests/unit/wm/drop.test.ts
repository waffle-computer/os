import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  DestinationKind,
  Direction,
  LayoutConst,
  LayoutMode,
  MAIN_OUTPUT,
  Refusal,
  Region,
  ShellMode,
  WindowStateKey,
  WmCommandKind,
  type DirectionValue,
  type LayoutModeValue,
  type RegionValue,
  type WindowRect,
} from '../../../src/wm'
import type { PlaceCommand } from '../../../src/wm/engine/commands'
import { draggable, dropAt } from '../../../src/wm/engine/drop'
import type { Point } from '../../../src/wm/engine/geometry'
import {
  addWayland,
  createEngine,
  MOBILE_VIEWPORT,
  placeAt,
  rectOf,
  type EngineHarness,
} from './harness'

const SIZE = { width: 400, height: 300 }
const IDS = ['a', 'b', 'c', 'd'] as const
const HALF_GAP = LayoutConst.DesktopGapPx / 2

function open(layout: LayoutModeValue): EngineHarness {
  const h = createEngine({ layout })
  for (const id of IDS) h.engine.run([addWayland(id, SIZE)])
  return h
}

/** What dropping column `id` with the pointer at `x` along the strip does. */
function dropColumn(h: EngineHarness, id: string, x: number) {
  const pointer = { x, y: 200 }
  return dropAt(h.engine.frame.get(), { id, pointer, corner: { x: x - 10, y: 190 } })
}

const beside = (id: string, windowId: string, side: DirectionValue): PlaceCommand => ({
  kind: WmCommandKind.Place,
  id,
  to: { kind: DestinationKind.Beside, windowId, side },
})

describe('Where a held column goes', () => {
  const h = open(LayoutMode.Scrolling)
  const rect = (id: string) => rectOf(h, id)!
  /** A point a share of the way into a column. */
  const into = (id: string, share: number) => rect(id).x + rect(id).width * share

  test('the nearer side of a column further on, and the far side of one right beside it', () => {
    const { Left, Right } = Direction
    const drops = [
      { id: 'a', x: into('c', 0.1), command: beside('a', 'c', Left) },
      { id: 'a', x: into('c', 0.9), command: beside('a', 'c', Right) },
      { id: 'a', x: into('b', 0.1), command: beside('a', 'b', Right) },
      { id: 'a', x: into('b', 0.9), command: beside('a', 'b', Right) },
      { id: 'd', x: into('c', 0.9), command: beside('d', 'c', Left) },
      { id: 'd', x: into('a', 0.6), command: beside('d', 'a', Right) },
      { id: 'd', x: into('a', 0.4), command: beside('d', 'a', Left) },
    ]
    for (const { id, x, command } of drops) expect(dropColumn(h, id, x)?.command).toEqual(command)
  })

  test('past an end it is the column there, and in a gap the nearer one', () => {
    expect(dropColumn(h, 'c', -4000)?.command).toEqual(beside('c', 'a', Direction.Left))
    expect(dropColumn(h, 'b', 9000)?.command).toEqual(beside('b', 'd', Direction.Right))
    const gap = rect('c').x - HALF_GAP
    expect(dropColumn(h, 'a', gap + 1)?.command).toEqual(beside('a', 'c', Direction.Left))
    expect(dropColumn(h, 'a', gap - 1)?.command).toEqual(beside('a', 'b', Direction.Right))
  })

  test('nothing over its own place', () => {
    for (const id of IDS) {
      for (const share of [0, 0.5, 1]) expect(dropColumn(h, id, into(id, share))).toBeNull()
    }
  })

  test('the hint is a bar down the middle of the gap', () => {
    const before = dropColumn(h, 'a', into('c', 0.1))!.hint!
    expect(before.x + before.width / 2).toBe(rect('c').x - HALF_GAP)
    expect(before).toMatchObject({ y: rect('c').y, height: rect('c').height })
    const last = dropColumn(h, 'a', 9000)!.hint!
    expect(last.x + last.width / 2).toBe(rect('d').x + rect('d').width + HALF_GAP)
  })

  test('every drop is one the window manager takes, and puts the column by the hint', () => {
    for (const id of IDS) {
      for (let x = 0; x < 2600; x += 37) {
        const drop = dropColumn(h, id, x)
        if (!drop) continue
        const moved = open(LayoutMode.Scrolling)
        const { command, hint } = drop
        expect(moved.engine.check(command)).toBeNull()
        // The column ends up right beside what was on either side of the gap.
        const around = IDS.filter((other) => other !== id && rect(other).x < hint!.x)
        moved.engine.run([command])
        expect(moved.engine.windowIds.indexOf(id)).toBe(around.length)
      }
    }
  })
})

describe('Where a held tile goes', () => {
  const h = open(LayoutMode.Tiling)
  const tiles = new Map(IDS.map((id) => [id as string, rectOf(h, id)!]))
  const { width, height } = DEFAULT_VIEWPORT
  const drop = (id: string, pointer: Point) =>
    dropAt(h.engine.frame.get(), { id, pointer, corner: pointer })
  /** The point these shares of the way across and down a tile. */
  const into = (id: string, across: number, down: number): Point => {
    const { x, y, ...size } = tiles.get(id)!
    return { x: x + size.width * across, y: y + size.height * down }
  }
  const holds = ({ x, y, ...size }: WindowRect, point: Point) =>
    point.x >= x && point.x <= x + size.width && point.y >= y && point.y <= y + size.height
  const half = (id: string, region: RegionValue): PlaceCommand => ({
    kind: WmCommandKind.Place,
    id,
    to: { kind: DestinationKind.Region, region },
  })
  const { Left, Right, Up, Down } = Direction

  test('a side of the tile under the pointer, or its place from the middle', () => {
    // `a` has the left half, `b` the quarter above, and `c` and `d` share the one below.
    const at = (across: number, down: number) => drop('a', into('d', across, down))!
    const { x, y, ...size } = tiles.get('d')!
    expect(at(0.5, 0.5)).toEqual({
      command: { kind: WmCommandKind.Swap, id: 'a', other: 'd' },
      hint: { x, y, ...size },
    })
    const near = (0.29 * Math.min(size.width, size.height)) / size.width
    const past = (0.31 * Math.min(size.width, size.height)) / size.width
    expect(at(near, 0.5).command).toEqual(beside('a', 'd', Left))
    expect(at(past, 0.5).command.kind).toBe(WmCommandKind.Swap)
    expect(at(1 - near, 0.5).command).toEqual(beside('a', 'd', Right))
    expect(at(0.5, 0.1).command).toEqual(beside('a', 'd', Up))
    expect(at(0.5, 0.9).command).toEqual(beside('a', 'd', Down))
    const { hint } = at(near, 0.5)
    expect(hint).toMatchObject({ x, y, height: size.height })
    expect(hint!.width).toBe(Math.round((size.width - LayoutConst.DesktopGapPx) / 2))
    const below = at(0.5, 0.9).hint!
    expect(below).toMatchObject({ x, width: size.width })
    expect(below.y + below.height).toBe(y + size.height)
  })

  test('half of the desktop by its edges, and past them', () => {
    const middle = { x: width / 2, y: height / 2 }
    // Each window is tried where its own tile isn't, as that comes first.
    for (const away of [31, 0, -200]) {
      expect(drop('d', { ...middle, x: away })?.command).toEqual(half('d', Region.LeftHalf))
      expect(drop('a', { ...middle, x: width - away })?.command).toEqual(
        half('a', Region.RightHalf),
      )
      expect(drop('a', { x: width * 0.9, y: away })?.command).toEqual(half('a', Region.TopHalf))
      expect(drop('a', { x: width * 0.9, y: height - away })?.command).toEqual(
        half('a', Region.BottomHalf),
      )
    }
    expect(drop('d', { ...middle, x: 33 })?.command).toEqual(beside('d', 'a', Left))
  })

  test('nothing over its own tile, also where that is by the edge of the desktop', () => {
    for (const id of IDS) {
      for (const share of [0, 0.02, 0.5, 1]) expect(drop(id, into(id, share, 0.01))).toBeNull()
    }
  })

  /** Runs what a drop of `id` at `point` would, and checks that it ends up as the hint says. */
  function expectDrop(id: string, point: Point): void {
    const found = drop(id, point)
    if (!found) return
    const { command, hint } = found
    const moved = open(LayoutMode.Tiling)
    const refusal = moved.engine.check(command)
    if (refusal !== null) {
      expect(refusal).toBe(Refusal.AlreadyThere)
      return
    }
    moved.engine.run([command])
    if (command.kind === WmCommandKind.Swap) {
      expect(holds(hint!, point)).toBe(true)
      expect(rectOf(moved, command.other)).toEqual(tiles.get(id)!)
    }
    // Only beside another tile does it end up somewhere else than the hint, as both move up.
    const beside = 'to' in command && command.to.kind === DestinationKind.Beside
    if (!beside) expect(rectOf(moved, id)).toEqual(hint!)
  }

  test('every drop is one the window manager takes, or refuses as no change', () => {
    const points: Point[] = []
    for (let x = -40; x < width + 40; x += 43) {
      for (let y = -40; y < height + 40; y += 37) points.push({ x, y })
    }
    for (const id of IDS) {
      for (const point of points) expectDrop(id, point)
    }
  })

  test('nowhere for the only tile', () => {
    const alone = createEngine({ layout: LayoutMode.Tiling })
    alone.engine.run([addWayland('a', SIZE)])
    for (const pointer of [
      { x: 2, y: 300 },
      { x: width / 2, y: height / 2 },
      { x: width / 2, y: height + 50 },
    ]) {
      const found = dropAt(alone.engine.frame.get(), { id: 'a', pointer, corner: pointer })
      if (found) expect(alone.engine.check(found.command)).toBe(Refusal.NothingThere)
    }
  })
})

describe('Where a held floating window goes', () => {
  test('to its corner, as near as its title bar stays within reach', () => {
    const h = open(LayoutMode.Floating)
    const at = (x: number, y: number) =>
      dropAt(h.engine.frame.get(), { id: 'a', pointer: { x, y }, corner: { x, y } })!
    expect(at(100, 50)).toEqual({ command: placeAt('a', 100, 50), hint: null })
    expect(at(-3000, -50)).toEqual({ command: placeAt('a', 80 - SIZE.width, 0), hint: null })
    for (const [x, y] of [
      [300, 200],
      [-3000, -50],
      [5000, 5000],
    ] as const) {
      const { command } = at(x, y)
      h.engine.run([command])
      const { x: left, y: top } = rectOf(h, 'a')!
      expect(command).toEqual(placeAt('a', left, top))
    }
  })
})

describe('Which windows can be dragged', () => {
  const draggables = (h: EngineHarness) =>
    IDS.filter((id) => draggable(h.engine.frame.get(), id)).join('')
  const fill = (id: string, state: 'maximized' | 'fullscreen') => ({
    kind: WmCommandKind.ToggleState,
    id,
    state,
  })

  test('all that float, except one that fills the desktop', () => {
    for (const state of [WindowStateKey.Maximized, WindowStateKey.Fullscreen]) {
      const h = open(LayoutMode.Floating)
      expect(draggables(h)).toBe('abcd')
      h.engine.run([fill('b', state)])
      expect(draggables(h)).toBe('acd')
    }
  })

  test('all columns and all tiles, unless one covers them', () => {
    for (const layout of [LayoutMode.Scrolling, LayoutMode.Tiling]) {
      for (const state of [WindowStateKey.Maximized, WindowStateKey.Fullscreen]) {
        const h = open(layout)
        expect(draggables(h)).toBe('abcd')
        h.engine.run([fill('b', state)])
        expect(draggables(h)).toBe('')
      }
    }
  })

  test('none on a phone, in Console mode or once it is closed', () => {
    const h = open(LayoutMode.Floating)
    h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'c' }])
    expect(draggables(h)).toBe('abd')
    const setViewport = (viewport: typeof DEFAULT_VIEWPORT) => ({
      kind: WmCommandKind.SetViewport,
      output: MAIN_OUTPUT,
      viewport,
    })
    h.engine.run([setViewport(MOBILE_VIEWPORT)])
    expect(draggables(h)).toBe('')
    h.engine.run([
      setViewport(DEFAULT_VIEWPORT),
      { kind: WmCommandKind.SetShell, shell: ShellMode.Console },
    ])
    expect(draggables(h)).toBe('')
  })

  test('a place in pixels is only for windows that float', () => {
    for (const layout of [LayoutMode.Scrolling, LayoutMode.Tiling]) {
      const h = open(layout)
      const before = h.engine.frame.get()
      h.engine.run([placeAt('a', 5, 5)])
      expect(h.engine.frame.get()).toBe(before)
    }
  })
})
