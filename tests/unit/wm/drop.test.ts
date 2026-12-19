import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  DestinationKind,
  Direction,
  LayoutConst,
  LayoutMode,
  MAIN_OUTPUT,
  ShellMode,
  WindowStateKey,
  WmCommandKind,
  type LayoutModeValue,
} from '../../../src/wm'
import { draggable, dropAt } from '../../../src/wm/engine/drop'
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

const beside = (windowId: string, side: 'left' | 'right') => ({
  kind: DestinationKind.Beside,
  windowId,
  side,
})

describe('Where a held column goes', () => {
  const h = open(LayoutMode.Scrolling)
  const rect = (id: string) => rectOf(h, id)!
  /** A point a share of the way into a column. */
  const into = (id: string, share: number) => rect(id).x + rect(id).width * share

  test('the nearer side of a column further on, and the far side of one right beside it', () => {
    const { Left, Right } = Direction
    const drops = [
      { id: 'a', x: into('c', 0.1), to: beside('c', Left) },
      { id: 'a', x: into('c', 0.9), to: beside('c', Right) },
      { id: 'a', x: into('b', 0.1), to: beside('b', Right) },
      { id: 'a', x: into('b', 0.9), to: beside('b', Right) },
      { id: 'd', x: into('c', 0.9), to: beside('c', Left) },
      { id: 'd', x: into('a', 0.6), to: beside('a', Right) },
      { id: 'd', x: into('a', 0.4), to: beside('a', Left) },
    ]
    for (const { id, x, to } of drops) expect(dropColumn(h, id, x)?.to).toEqual(to)
  })

  test('past an end it is the column there, and in a gap the nearer one', () => {
    expect(dropColumn(h, 'c', -4000)?.to).toEqual(beside('a', Direction.Left))
    expect(dropColumn(h, 'b', 9000)?.to).toEqual(beside('d', Direction.Right))
    const gap = rect('c').x - HALF_GAP
    expect(dropColumn(h, 'a', gap + 1)?.to).toEqual(beside('c', Direction.Left))
    expect(dropColumn(h, 'a', gap - 1)?.to).toEqual(beside('b', Direction.Right))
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
        const { to, hint } = drop
        expect(moved.engine.check({ kind: WmCommandKind.Place, id, to })).toBeNull()
        // The column ends up right beside what was on either side of the gap.
        const around = IDS.filter((other) => other !== id && rect(other).x < hint!.x)
        moved.engine.run([{ kind: WmCommandKind.Place, id, to }])
        expect(moved.engine.windowIds.indexOf(id)).toBe(around.length)
      }
    }
  })
})

describe('Where a held floating window goes', () => {
  test('to its corner, as near as its title bar stays within reach', () => {
    const h = open(LayoutMode.Floating)
    const at = (x: number, y: number) =>
      dropAt(h.engine.frame.get(), { id: 'a', pointer: { x, y }, corner: { x, y } })
    expect(at(100, 50)).toEqual({
      to: { kind: DestinationKind.Position, x: 100, y: 50 },
      hint: null,
    })
    expect(at(-3000, -50)?.to).toMatchObject({ x: 80 - SIZE.width, y: 0 })
    for (const [x, y] of [
      [300, 200],
      [-3000, -50],
      [5000, 5000],
    ] as const) {
      const { to } = at(x, y)!
      h.engine.run([{ kind: WmCommandKind.Place, id: 'a', to }])
      expect(rectOf(h, 'a')).toMatchObject({ x: to.kind === DestinationKind.Position ? to.x : NaN })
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

  test('all columns, unless one covers them', () => {
    for (const state of [WindowStateKey.Maximized, WindowStateKey.Fullscreen]) {
      const h = open(LayoutMode.Scrolling)
      expect(draggables(h)).toBe('abcd')
      h.engine.run([fill('b', state)])
      expect(draggables(h)).toBe('')
    }
  })

  test('none in Tiling, on a phone, in Console mode or once it is closed', () => {
    const h = open(LayoutMode.Tiling)
    expect(draggables(h)).toBe('')
    h.engine.run([
      { kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Floating },
      { kind: WmCommandKind.RemoveWindow, id: 'c' },
    ])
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
