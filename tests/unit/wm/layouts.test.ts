import { describe, expect, test } from 'bun:test'
import {
  computeScrollingColumns,
  computeWorkArea,
  DEFAULT_CONSTRAINTS,
  FloatingLayoutState,
  FormFactor,
  formFactorOf,
  LayoutConst,
  LayoutMode,
  MAIN_OUTPUT,
  ResizeEdge,
  singleAppRect,
  TilingSplitTree,
  WmCommandKind,
} from '../../../src/wm'
import { addWayland, createEngine, type EngineHarness } from './harness'

const WORK = { x: 0, y: 0, width: 1280, height: 720 }

interface LayoutRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

function rectArea(rect: LayoutRect): number {
  return rect.width * rect.height
}

function expectLeafSplit(
  parentBefore: LayoutRect,
  parentAfter: LayoutRect,
  childAfter: LayoutRect,
): void {
  expect(parentAfter.x).toBe(parentBefore.x)
  expect(parentAfter.y).toBe(parentBefore.y)
  expect(childAfter.x).toBeGreaterThanOrEqual(parentBefore.x)
  expect(childAfter.y).toBeGreaterThanOrEqual(parentBefore.y)
  expect(childAfter.x + childAfter.width).toBeLessThanOrEqual(parentBefore.x + parentBefore.width)
  expect(childAfter.y + childAfter.height).toBeLessThanOrEqual(parentBefore.y + parentBefore.height)
  expect(rectArea(parentAfter)).toBeLessThan(rectArea(parentBefore))
}

function expectOtherRectsUnchanged(
  before: ReadonlyMap<string, LayoutRect>,
  after: ReadonlyMap<string, LayoutRect>,
  splitId: string,
): void {
  for (const [id, rect] of before) {
    if (id === splitId) continue
    expect(after.get(id)).toEqual(rect)
  }
}

function computeViewport() {
  return {
    width: WORK.width,
    height: WORK.height,
    safeTop: 0,
    safeRight: 0,
    safeBottom: 0,
    safeLeft: 0,
    keyboardInsetBottom: 0,
    scale: 1,
    coarsePointer: false,
  }
}

describe('Window manager layouts', () => {
  test('FloatingLayoutState remembers rectangles, cascades, clamps move, and resizes from edges', () => {
    const state = new FloatingLayoutState()
    const r1 = state.ensureWindow('w1', WORK, DEFAULT_CONSTRAINTS)
    const r2 = state.ensureWindow('w2', WORK, DEFAULT_CONSTRAINTS)
    expect(r2.x).toBeGreaterThan(r1.x)
    expect(r2.y).toBeGreaterThan(r1.y)
    expect(state.getZOrder()).toEqual(['w1', 'w2'])

    state.raise('w1')
    expect(state.getZOrder()).toEqual(['w2', 'w1'])

    state.move('w1', -5000, -5000, r1, WORK)
    const moved = state.getRect('w1')!
    expect(moved.y).toBe(0)
    expect(moved.x + moved.width).toBeGreaterThanOrEqual(80)

    const limits = { minWidth: 200, minHeight: 150, maxWidth: 800, maxHeight: 600 }
    const resized = state.resize(
      'w1',
      { from: moved, edge: ResizeEdge.TopLeft, dx: -40, dy: 30 },
      limits,
      WORK,
    )!
    expect(resized.width).toBe(Math.min(800, moved.width + 40))
    expect(resized.height).toBe(moved.height - 30)
    expect(resized.y + resized.height).toBe(moved.y + moved.height)

    // Min constraint clamp, away from the edge of the work area
    state.setPosition('w1', 100, 100)
    const tiny = state.resize(
      'w1',
      { from: state.getRect('w1')!, edge: ResizeEdge.BottomRight, dx: -10000, dy: -10000 },
      limits,
      WORK,
    )!
    expect(tiny.width).toBe(200)
    expect(tiny.height).toBe(150)

    state.remove('w2')
    expect(state.getZOrder()).toEqual(['w1'])
  })

  test('FloatingLayoutState sizes a window the same when it is added and when it follows its client', () => {
    const state = new FloatingLayoutState()
    // A 64x64 client with a title bar is smaller than the default minimum.
    const preferred = { width: 64, height: 97 }
    const added = state.ensureWindow('wl', WORK, DEFAULT_CONSTRAINTS, preferred)
    state.setSize('wl', preferred, DEFAULT_CONSTRAINTS)
    expect(state.getRect('wl')).toEqual(added)
    expect(added).toMatchObject({ width: 160, height: 120 })

    state.setSize('wl', { width: 300, height: 233 }, DEFAULT_CONSTRAINTS)
    expect(state.getRect('wl')).toEqual({ x: added.x, y: added.y, width: 300, height: 233 })
    state.setSize('missing', preferred, DEFAULT_CONSTRAINTS)
    expect(state.getRect('missing')).toBeUndefined()
  })

  test('computeScrollingColumns arranges horizontal columns and centers focused column', () => {
    const fractions = new Map([
      ['t1', 0.5],
      ['w1', 0.5],
      ['w2', 0.5],
    ])
    const layout = computeScrollingColumns(['t1', 'w1', 'w2'], 'w2', WORK, fractions)
    const rT1 = layout.rects.get('t1')!
    const rW1 = layout.rects.get('w1')!
    const rW2 = layout.rects.get('w2')!
    expect(rW1.x).toBeGreaterThan(rT1.x + rT1.width)
    expect(rW2.x).toBeGreaterThan(rW1.x + rW1.width)
    expect(layout.totalWidth).toBeGreaterThan(WORK.width)
    expect(layout.scrollLeftForFocus).toBeGreaterThan(0)
    expect(layout.scrollLeftForFocus).toBeLessThanOrEqual(layout.totalWidth - WORK.width)
  })

  test('TilingSplitTree splits along longer axis and promotes sibling cleanly on removal', () => {
    const tree = new TilingSplitTree()
    tree.insert('a', null, WORK)
    tree.insert('b', 'a', WORK)
    tree.insert('c', 'b', WORK)

    const rects = tree.computeRects(WORK, 10)
    const ra = rects.get('a')!
    const rb = rects.get('b')!
    const rc = rects.get('c')!
    // First split is horizontal (1280 >= 720); second split of 'b' (623x696) is vertical.
    expect(ra.x + ra.width).toBeLessThanOrEqual(rb.x)
    expect(rb.y + rb.height).toBeLessThanOrEqual(rc.y)

    tree.remove('b')
    const afterRemove = tree.computeRects(WORK, 10)
    expect(afterRemove.has('b')).toBe(false)
    expect(afterRemove.get('c')!.height).toBe(afterRemove.get('a')!.height)

    tree.remove('a')
    tree.remove('c')
    expect(tree.root).toBeNull()
  })

  test('TilingSplitTree balances batch insertion across the largest leaf instead of crushing the first window', () => {
    const tree = new TilingSplitTree()
    for (let i = 1; i <= 8; i++) {
      tree.insert(`w${i}`, null, WORK)
    }
    const rects = tree.computeRects(WORK, 12)
    expect(rects.size).toBe(8)
    for (const rect of rects.values()) {
      expect(rect.width).toBeGreaterThanOrEqual(280)
      expect(rect.height).toBeGreaterThanOrEqual(320)
    }
  })

  test('tiling balances an 8-window initial population and splits the focused leaf even when non-first or non-largest', () => {
    const h = createEngine({
      viewport: { ...computeViewport(), width: WORK.width, height: WORK.height },
    })
    const rects = (harness: EngineHarness) =>
      new Map(Array.from(harness.engine.frame.get().windows, ([id, view]) => [id, view.rect]))
    h.engine.run(
      Array.from({ length: 8 }, (_, i) =>
        addWayland(`w${i + 1}`, { width: 0, height: 0 }, { focus: i === 0 }),
      ),
    )
    expect(h.engine.focusedId).toBe('w1')

    // Switching into tiling with w1 focused balances all 8 leaves instead of crushing w1.
    h.engine.run([
      { kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Tiling },
    ])
    const beforeW9 = rects(h)
    expect(beforeW9.size).toBe(8)
    for (const rect of beforeW9.values()) {
      expect(rect.width).toBeGreaterThanOrEqual(280)
      expect(rect.height).toBeGreaterThanOrEqual(320)
    }

    // Window 9 splits the focused leaf (w1), leaving w2..w8 unchanged.
    h.engine.run([addWayland('w9', { width: 0, height: 0 })])
    const afterW9 = rects(h)
    expect(afterW9.size).toBe(9)
    expectOtherRectsUnchanged(beforeW9, afterW9, 'w1')
    expectLeafSplit(beforeW9.get('w1')!, afterW9.get('w1')!, afterW9.get('w9')!)

    // Focusing w5 and adding w10 splits w5 rather than w1 or the first largest leaf (w2).
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'w5' }])
    expect(h.engine.focusedId).toBe('w5')
    h.engine.run([addWayland('w10', { width: 0, height: 0 })])
    const afterW10 = rects(h)
    expect(afterW10.size).toBe(10)
    expectOtherRectsUnchanged(afterW9, afterW10, 'w5')
    expectLeafSplit(afterW9.get('w5')!, afterW10.get('w5')!, afterW10.get('w10')!)

    // w10 is focused and smaller than w2; w11 splits w10, not a larger fallback leaf.
    expect(h.engine.focusedId).toBe('w10')
    expect(rectArea(afterW10.get('w10')!)).toBeLessThan(rectArea(afterW10.get('w2')!))
    h.engine.run([addWayland('w11', { width: 0, height: 0 })])
    const afterW11 = rects(h)
    expect(afterW11.size).toBe(11)
    expectOtherRectsUnchanged(afterW10, afterW11, 'w10')
    expectLeafSplit(afterW10.get('w10')!, afterW11.get('w10')!, afterW11.get('w11')!)
  })

  test('the single-app rect reserves safe areas, the keyboard inset and the home handle', () => {
    const phone = {
      width: 390,
      height: 844,
      safeTop: 47,
      safeRight: 0,
      safeBottom: 34,
      safeLeft: 0,
      keyboardInsetBottom: 260,
      scale: 3,
      coarsePointer: true,
    }
    expect(formFactorOf(phone)).toBe(FormFactor.Mobile)
    const work = computeWorkArea(phone)
    expect(work).toEqual({ x: 0, y: 47, width: 390, height: 503 })
    const app = singleAppRect(work)
    expect(app).toEqual({ ...work, height: work.height - LayoutConst.HomeHandlePx })
  })

  test('a phone needs a coarse pointer and a viewport under the mobile breakpoint', () => {
    const narrow = { ...computeViewport(), width: LayoutConst.MobileBreakpointPx - 1 }
    expect(formFactorOf(narrow)).toBe(FormFactor.Desktop)
    expect(formFactorOf({ ...narrow, coarsePointer: true })).toBe(FormFactor.Mobile)
    const wide = { ...narrow, width: LayoutConst.MobileBreakpointPx, coarsePointer: true }
    expect(formFactorOf(wide)).toBe(FormFactor.Desktop)
  })
})
