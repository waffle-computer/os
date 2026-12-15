import { describe, expect, test } from 'bun:test'
import {
  computeMobileLayout,
  computeScrollingColumns,
  computeWorkArea,
  createFloatingWindowManager,
  createTilingWindowManager,
  DEFAULT_CONSTRAINTS,
  FloatingLayoutState,
  isMobileViewport,
  ResizeEdge,
  TilingSplitTree,
  WindowKind,
  WindowTree,
} from '../../../src/wm'
import { FakeDocument } from './fake-dom'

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

    const moved = state.move('w1', -5000, -5000, WORK)!
    expect(moved.y).toBe(0)
    expect(moved.x + moved.width).toBeGreaterThanOrEqual(80)

    const resized = state.resize('w1', ResizeEdge.TopLeft, -40, -30, {
      minWidth: 200,
      minHeight: 150,
      maxWidth: 800,
      maxHeight: 600,
    })!
    expect(resized.width).toBe(Math.min(800, moved.width + 40))
    expect(resized.height).toBe(Math.min(600, moved.height + 30))

    // Min constraint clamp
    const tiny = state.resize('w1', ResizeEdge.BottomRight, -10000, -10000, {
      minWidth: 200,
      minHeight: 150,
      maxWidth: 800,
      maxHeight: 600,
    })!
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
    state.followPreferred('wl', preferred, DEFAULT_CONSTRAINTS)
    expect(state.getRect('wl')).toEqual(added)
    expect(added).toMatchObject({ width: 160, height: 120 })

    state.followPreferred('wl', { width: 300, height: 233 }, DEFAULT_CONSTRAINTS)
    expect(state.getRect('wl')).toEqual({ x: added.x, y: added.y, width: 300, height: 233 })
    state.followPreferred('missing', preferred, DEFAULT_CONSTRAINTS)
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

  test('createTilingWindowManager balances an 8-window initial snapshot and splits the focused leaf even when non-first or non-largest', () => {
    const doc = new FakeDocument()
    const root = doc.createElement('div') as unknown as HTMLElement
    const wmTree = new WindowTree<HTMLElement>({}, { width: WORK.width, height: WORK.height })
    wmTree.swapManager(createFloatingWindowManager(), root)

    for (let i = 1; i <= 8; i++) {
      wmTree.addWindow({
        id: `w${i}`,
        kind: WindowKind.Wayland,
        title: `Window ${i}`,
        mount: doc.createElement('div') as unknown as HTMLElement,
        focus: i === 1,
      })
    }
    expect(wmTree.focusedId).toBe('w1')

    // Switching into Tiling with w1 focused must balance all 8 initial leaves instead of crushing w1.
    wmTree.swapManager(createTilingWindowManager(), root)
    const beforeW9 = new Map(wmTree.placements.map((p) => [p.id, p.rect]))
    expect(beforeW9.size).toBe(8)
    for (const rect of beforeW9.values()) {
      expect(rect.width).toBeGreaterThanOrEqual(280)
      expect(rect.height).toBeGreaterThanOrEqual(320)
    }

    // Window #9 splits the initially focused leaf (w1), leaving w2..w8 unchanged.
    wmTree.addWindow({
      id: 'w9',
      kind: WindowKind.Wayland,
      title: 'Window 9',
      mount: doc.createElement('div') as unknown as HTMLElement,
      focus: true,
    })
    const afterW9 = new Map(wmTree.placements.map((p) => [p.id, p.rect]))
    expect(afterW9.size).toBe(9)
    expectOtherRectsUnchanged(beforeW9, afterW9, 'w1')
    expectLeafSplit(beforeW9.get('w1')!, afterW9.get('w1')!, afterW9.get('w9')!)

    // Focusing a different leaf (w5) and inserting w10 must split w5 rather than w1 or the first largest leaf (w2).
    wmTree.focus('w5')
    expect(wmTree.focusedId).toBe('w5')
    wmTree.addWindow({
      id: 'w10',
      kind: WindowKind.Wayland,
      title: 'Window 10',
      mount: doc.createElement('div') as unknown as HTMLElement,
      focus: true,
    })
    const afterW10 = new Map(wmTree.placements.map((p) => [p.id, p.rect]))
    expect(afterW10.size).toBe(10)
    expectOtherRectsUnchanged(afterW9, afterW10, 'w5')
    expectLeafSplit(afterW9.get('w5')!, afterW10.get('w5')!, afterW10.get('w10')!)

    // w10 is now focused and strictly smaller than full-size leaves like w2; inserting w11 must split w10, not a larger fallback leaf.
    expect(wmTree.focusedId).toBe('w10')
    expect(rectArea(afterW10.get('w10')!)).toBeLessThan(rectArea(afterW10.get('w2')!))
    wmTree.addWindow({
      id: 'w11',
      kind: WindowKind.Wayland,
      title: 'Window 11',
      mount: doc.createElement('div') as unknown as HTMLElement,
      focus: true,
    })
    const afterW11 = new Map(wmTree.placements.map((p) => [p.id, p.rect]))
    expect(afterW11.size).toBe(11)
    expectOtherRectsUnchanged(afterW10, afterW11, 'w10')
    expectLeafSplit(afterW10.get('w10')!, afterW11.get('w10')!, afterW11.get('w11')!)

    wmTree.dispose()
  })

  test('computeMobileLayout reserves safe areas, keyboard inset, and switcher bar', () => {
    const phone = {
      width: 390,
      height: 844,
      safeTop: 47,
      safeRight: 0,
      safeBottom: 34,
      safeLeft: 0,
      keyboardInsetBottom: 260,
      scale: 3,
    }
    expect(isMobileViewport(phone)).toBe(true)
    const work = computeWorkArea(phone)
    expect(work).toEqual({ x: 0, y: 47, width: 390, height: 503 })

    const mobile = computeMobileLayout(['term-1', 'weston-1'], 'weston-1', phone)
    expect(mobile.activeId).toBe('weston-1')
    expect(mobile.switcherRect.height).toBe(44)
    expect(mobile.contentRect.height + mobile.switcherRect.height).toBe(work.height)
  })
})
