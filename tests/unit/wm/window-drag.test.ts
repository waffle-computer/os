import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  DestinationKind,
  Direction,
  LayoutConst,
  LayoutMode,
  MAIN_OUTPUT,
  PointerActivation,
  Region,
  WindowStateKey,
  WmCommandKind,
  type ArrangeCommand,
  type DirectionValue,
  type LayoutModeValue,
  type ViewportMetrics,
  type WindowRect,
  type WmCommand,
} from '../../../src/wm'
import type { Destination } from '../../../src/wm/engine/commands'
import { WindowDragConst } from '../../../src/wm/view/window-drag'
import { FakeEvent, type FakeElement, type FakeEventInit } from './fake-dom'
import { addTerminal, addWayland, clearLog, createViews, rectOf, type ViewHarness } from './harness'

const SIZE = { width: 400, height: 300 }
const IDS = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8'] as const
const WIDTH = DEFAULT_VIEWPORT.width
/** The layouts where windows share the desktop, and all of them. */
const SHARED: readonly LayoutModeValue[] = [LayoutMode.Scrolling, LayoutMode.Tiling]
const LAYOUTS = SHARED.concat(LayoutMode.Floating)
/** Where a press takes a window, from its top left corner. */
const GRIP = { x: 40, y: 12 }
const FRAME_MS = 16
const POSE_RE = /^translate\((-?[\d.]+)px, (-?[\d.]+)px\) scale\(([\d.]+)\)$/

const layoutTo = (layout: LayoutModeValue): WmCommand => ({
  kind: WmCommandKind.SetLayout,
  output: MAIN_OUTPUT,
  layout,
})
const maximize = (id: string): WmCommand => ({
  kind: WmCommandKind.ToggleState,
  id,
  state: WindowStateKey.Maximized,
})
const viewportTo = (viewport: ViewportMetrics): WmCommand => ({
  kind: WmCommandKind.SetViewport,
  output: MAIN_OUTPUT,
  viewport,
})
const focus = (id: string): WmCommand => ({ kind: WmCommandKind.Focus, id })

/** Windows `ids` in a layout, the first in front, without motion unless a test turns it on. */
function open(layout: LayoutModeValue, ids: readonly string[] = IDS): ViewHarness {
  const h = createViews({ layout })
  for (const id of ids) h.mount(addWayland(id, SIZE))
  h.engine.run([focus(ids[0]!)])
  h.engine.frame.flush()
  clearLog(h.log)
  return h
}

function layerOf(h: ViewHarness): FakeElement {
  return h.root.findFirst((el) => el.classList.contains('wos-wm'))!
}

const marks = (h: ViewHarness, name: string) =>
  layerOf(h)
    .findFirst((el) => el.classList.contains('wos-wm-marks'))!
    .children.filter((el) => el.classList.contains(name))
const outline = (h: ViewHarness) => marks(h, 'wos-wm-outline')[0] ?? null
const hint = (h: ViewHarness) =>
  marks(h, 'wos-wm-hint').find((el) => el.classList.contains('is-shown')) ?? null

function pointer(type: string, x: number, y: number, init: FakeEventInit = {}): FakeEvent {
  const buttons = type === 'pointerup' ? 0 : 1
  return new FakeEvent(type, { pointerType: 'mouse', clientX: x, clientY: y, buttons, ...init })
}

/** A press on the title bar of window `id`, and what the pointer does from there. */
function take(h: ViewHarness, id: string, init: FakeEventInit = {}) {
  const rect = rectOf(h, id)!
  const from = { x: rect.x - layerOf(h).scrollLeft + GRIP.x, y: rect.y + GRIP.y }
  h.part(id, 'wos-win-bar').dispatchEvent(pointer('pointerdown', from.x, from.y, init))
  return {
    from,
    move(x: number, y = from.y): void {
      h.doc.body.dispatchEvent(pointer('pointermove', x, y, init))
    },
    up(x: number, y = from.y): void {
      // The browser sends it to whatever is there once the window is gone.
      const bar = h.frameOf(id) ? h.part(id, 'wos-win-bar') : h.doc.body
      bar.dispatchEvent(pointer('pointerup', x, y, init))
    },
  }
}

/** Runs frames for `ms`, `frameMs` apart. */
function run(h: ViewHarness, ms: number, frameMs = FRAME_MS): void {
  for (let i = 0; i < Math.round(ms / frameMs); i++) {
    h.time += frameMs
    h.clock.tick()
  }
}

/** Where the held window is drawn on the stage, and at what scale. */
function pose(h: ViewHarness, id: string) {
  const match = POSE_RE.exec(h.frameOf(id).style.transform ?? '')!
  const rect = rectOf(h, id)!
  const [x, y, scale] = match.slice(1).map(Number) as [number, number, number]
  return { x: rect.x + x - layerOf(h).scrollLeft, y: rect.y + y, scale }
}

/** All that a drag could leave behind. */
function look(h: ViewHarness) {
  const { windowIds } = h.engine.frame.get().outputs.get(MAIN_OUTPUT)!
  const frames = windowIds.map((id) => {
    const { className, classList, style } = h.frameOf(id)
    return {
      id,
      className,
      held: classList.contains('is-held'),
      style: { transform: '', ...style },
    }
  })
  const layer = layerOf(h)
  return {
    frames,
    children: layer.children.length,
    dragging: layer.dataset.wmDragging,
    scroll: layer.scrollLeft,
  }
}

const escape = () => new FakeEvent('keydown', { key: 'Escape', code: 'Escape' })

describe('Dragging a column', () => {
  test('starts 8 px from the press, shrinks the window and leaves an outline in its place', () => {
    const h = open(LayoutMode.Scrolling)
    const { from, move } = take(h, 'c1')
    move(from.x + PointerActivation.MouseDistancePx - 1)
    expect(h.held).toBeNull()
    move(from.x + PointerActivation.MouseDistancePx)
    expect(h.held).toBe('c1')
    const rect = rectOf(h, 'c1')!
    const scale = Math.min(
      WindowDragConst.HeldWidthPx / rect.width,
      WindowDragConst.HeldHeightPx / rect.height,
    )
    move(300, 200)
    h.clock.tick()
    const held = pose(h, 'c1')
    expect(held.scale).toBeCloseTo(scale, 6)
    expect(held.x + GRIP.x * scale).toBeCloseTo(300, 6)
    expect(held.y + GRIP.y * scale).toBeCloseTo(200, 6)
    expect(outline(h)!.style).toMatchObject({
      translate: `${rect.x}px ${rect.y}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    })
    expect(h.frameOf('c1').pointerCaptures).toEqual([1])
    expect(layerOf(h).dataset.wmDragging).toBe('true')
    expect(h.log.reports).toEqual([])
    expect(h.log.configures).toEqual([])
  })

  test('a drop sends one command, for the gap the hint shows', () => {
    const h = open(LayoutMode.Scrolling)
    const { from, move, up } = take(h, 'c1')
    move(from.x + 20)
    expect(hint(h)).toBeNull()
    const second = rectOf(h, 'c2')!
    move(second.x + 60)
    h.clock.tick()
    const bar = hint(h)!
    expect(bar.style).toMatchObject({ height: `${second.height}px` })
    const frame = h.engine.frame.get()
    up(second.x + 60)
    expect(h.log.reports.map(({ command }) => command)).toEqual([
      {
        kind: WmCommandKind.Place,
        id: 'c1',
        to: { kind: DestinationKind.Beside, windowId: 'c2', side: Direction.Right },
      },
    ])
    expect(h.engine.frame.get()).not.toBe(frame)
    expect(h.engine.windowIds.slice(0, 3)).toEqual(['c2', 'c1', 'c3'])
    expect(h.held).toBeNull()
    expect(hint(h)).toBeNull()
    expect(outline(h)).toBeNull()
    // The strip follows the window that moved, which is in front.
    expect(layerOf(h).scrollLeft).toBe(h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.scrollLeft!)
  })

  test('dragging, stepping and placing end in the same state', () => {
    const order = (act: (h: ViewHarness) => void) => {
      const h = open(LayoutMode.Scrolling)
      act(h)
      const { windows, outputs } = h.engine.frame.get()
      return { windows: Array.from(windows.values()), output: outputs.get(MAIN_OUTPUT) }
    }
    const dragged = order((h) => {
      const { move, up } = take(h, 'c1')
      move(rectOf(h, 'c2')!.x + 60)
      up(rectOf(h, 'c2')!.x + 60)
    })
    const place: ArrangeCommand = {
      kind: WmCommandKind.Place,
      id: 'c1',
      to: { kind: DestinationKind.Beside, windowId: 'c2', side: Direction.Right },
    }
    expect(order((h) => h.engine.run([place]))).toEqual(dragged)
    const step: ArrangeCommand = {
      kind: WmCommandKind.Step,
      id: 'c1',
      direction: Direction.Right,
    }
    expect(order((h) => h.engine.run([step]))).toEqual(dragged)
  })

  const cancellations: readonly {
    readonly name: string
    readonly end: (h: ViewHarness) => void
  }[] = [
    { name: 'Escape', end: (h) => void h.doc.body.dispatchEvent(escape()) },
    {
      name: 'a pointer the browser takes',
      end: (h) => void h.doc.body.dispatchEvent(pointer('pointercancel', 0, 0)),
    },
    {
      name: 'a page that loses focus',
      end: (h) => void h.doc.defaultView.dispatchEvent(new FakeEvent('blur')),
    },
    {
      name: 'a hidden page',
      end: (h) => {
        h.doc.visibilityState = 'hidden'
        h.doc.body.dispatchEvent(new FakeEvent('visibilitychange'))
      },
    },
  ]
  const buttonlessMove = {
    name: 'a button that came up elsewhere',
    end: (h: ViewHarness) =>
      void h.doc.body.dispatchEvent(pointer('pointermove', 900, 300, { buttons: 0 })),
  }
  const endings = cancellations.concat(buttonlessMove)
  for (const layout of LAYOUTS) {
    const layoutEndings = layout === LayoutMode.Floating ? cancellations : endings
    for (const { name, end } of layoutEndings) {
      test(`${name} puts the window back and sends nothing, in ${layout}`, () => {
        const h = open(layout)
        const before = look(h)
        const frame = h.engine.frame.get()
        const { move, up } = take(h, 'c1')
        move(700, 300)
        h.clock.tick()
        expect(h.held).toBe('c1')
        end(h)
        expect(h.held).toBeNull()
        expect(look(h)).toEqual(before)
        // The button may still be down; nothing it does now counts.
        move(400, 200)
        h.clock.tick()
        up(400, 200)
        expect(look(h)).toEqual(before)
        expect(h.engine.frame.get()).toBe(frame)
        expect(h.log.reports).toEqual([])
      })
    }
  }

  test('a button that came up elsewhere keeps a floating window at its last pressed place', () => {
    const h = open(LayoutMode.Floating)
    const { move, up } = take(h, 'c1')
    move(700, 300)
    h.clock.tick()
    expect(h.held).toBe('c1')
    buttonlessMove.end(h)
    expect(h.held).toBeNull()
    expect(rectOf(h, 'c1')).toMatchObject({ x: 700 - GRIP.x, y: 300 - GRIP.y })
    expect(h.log.reports).toHaveLength(1)
    move(400, 200)
    h.clock.tick()
    up(400, 200)
    expect(rectOf(h, 'c1')).toMatchObject({ x: 700 - GRIP.x, y: 300 - GRIP.y })
    expect(h.log.reports).toHaveLength(1)
  })

  function releasedCapture(h: ViewHarness) {
    const drag = take(h, 'c1')
    drag.move(700, 300)
    h.clock.tick()
    const mouse = { buttons: 0, button: -1 }
    h.frameOf('c1').dispatchEvent(pointer('lostpointercapture', 700, 300, mouse))
    h.doc.body.dispatchEvent(pointer('pointermove', 701, 302, mouse))
    return drag
  }

  test('capture loss and a final buttonless move leave the release to choose the drop', () => {
    const h = open(LayoutMode.Floating)
    const { up } = releasedCapture(h)
    up(714, 320)
    expect(rectOf(h, 'c1')).toMatchObject({ x: 714 - GRIP.x, y: 320 - GRIP.y })
    expect(h.log.reports).toHaveLength(1)
    expect(h.clock.pending).toBe(0)
  })

  test.each(LAYOUTS)(
    'capture loss waits past the current rendering step for a trailing release in %s',
    (layout) => {
      const h = open(layout)
      const { up } = releasedCapture(h)
      // rAF callbacks in the same BeginMainFrame as rAF-aligned input must not preempt pointerup.
      h.clock.tick()
      expect(h.held).toBe('c1')
      const targetX = layout === LayoutMode.Floating ? 714 : rectOf(h, 'c2')!.x + 60
      const targetY = layout === LayoutMode.Floating ? 320 : rectOf(h, 'c2')!.y + 40
      up(targetX, targetY)
      expect(h.held).toBeNull()
      expect(h.log.reports).toHaveLength(1)
      expect(h.clock.pending).toBe(0)
      if (layout === LayoutMode.Floating) {
        expect(rectOf(h, 'c1')).toMatchObject({ x: 714 - GRIP.x, y: 320 - GRIP.y })
      }
    },
  )

  test('a buttonless move after silent pending-capture loss still honors the trailing release', () => {
    const h = open(LayoutMode.Floating)
    const { from, move, up } = take(h, 'c1')
    move(from.x + 24, from.y + 12)
    // Simulate Blink discarding pending capture on a buttonless move without lostpointercapture.
    h.frameOf('c1').releasePointerCapture(1)
    h.doc.body.dispatchEvent(
      pointer('pointermove', from.x + 30, from.y + 16, { buttons: 0, button: -1 }),
    )
    h.clock.tick()
    expect(h.held).toBe('c1')
    up(from.x + 42, from.y + 22)
    expect(h.held).toBeNull()
    expect(rectOf(h, 'c1')).toMatchObject({
      x: from.x + 42 - GRIP.x,
      y: from.y + 22 - GRIP.y,
    })
    expect(h.log.reports).toHaveLength(1)
    expect(h.clock.pending).toBe(0)
  })

  function watchWheel(h: ViewHarness) {
    const canvas = h.frameOf('c2').findFirst((el) => el.tagName === 'CANVAS')!
    let count = 0
    canvas.addEventListener('wheel', () => count++)
    return () => {
      canvas.dispatchEvent(new FakeEvent('wheel'))
      return count
    }
  }

  test('a lost release in Floating settles at the last pressed place and frees the wheel', () => {
    const h = open(LayoutMode.Floating)
    const spin = watchWheel(h)
    const { up } = releasedCapture(h)
    h.clock.tick()
    h.clock.tick()
    expect(h.held).toBeNull()
    expect(rectOf(h, 'c1')).toMatchObject({ x: 700 - GRIP.x, y: 300 - GRIP.y })
    expect(h.log.reports).toHaveLength(1)
    expect(spin()).toBe(1)
    up(710, 310)
    expect(rectOf(h, 'c1')).toMatchObject({ x: 700 - GRIP.x, y: 300 - GRIP.y })
    expect(h.log.reports).toHaveLength(1)
  })

  test.each(SHARED)(
    'a lost release puts the window back and cannot take a later release in %s',
    (layout) => {
      const h = open(layout)
      const before = look(h)
      const { up } = releasedCapture(h)
      h.clock.tick()
      h.clock.tick()
      expect(h.held).toBeNull()
      up(710, 310)
      expect(look(h)).toEqual(before)
      expect(h.log.reports).toEqual([])
    },
  )

  for (const { name, end } of cancellations) {
    test(`${name} cannot turn a lost capture into a late drop`, () => {
      const h = open(LayoutMode.Floating)
      const before = look(h)
      const { up } = releasedCapture(h)
      end(h)
      h.clock.tick()
      h.clock.tick()
      up(714, 320)
      expect(look(h)).toEqual(before)
      expect(h.log.reports).toEqual([])
    })
  }

  test.each(['blur', 'Escape'])(
    '%s after capture loss frees the wheel without a release',
    (end) => {
      const h = open(LayoutMode.Floating)
      const spin = watchWheel(h)
      releasedCapture(h)
      if (end === 'blur') h.doc.defaultView.dispatchEvent(new FakeEvent('blur'))
      else h.doc.body.dispatchEvent(escape())
      h.clock.tick()
      h.clock.tick()
      expect(spin()).toBe(1)
      expect(h.held).toBeNull()
      expect(h.log.reports).toEqual([])
      h.abort.abort()
    },
  )

  test.each(['frame', 'pointercancel'])('a new press during %s still holds the strip', (end) => {
    const h = createViews({
      layout: LayoutMode.Scrolling,
      onWindowHeld(id) {
        if (id === null) take(h, 'c1')
      },
    })
    for (const id of IDS) h.mount(addWayland(id, SIZE))
    h.engine.run([focus('c1')])
    h.engine.frame.flush()
    releasedCapture(h)
    if (end === 'pointercancel') {
      const cancel = pointer('pointercancel', 700, 300, { buttons: 0 })
      h.doc.body.dispatchEvent(cancel)
      expect(cancel.propagationStopped).toBe(true)
    }
    h.clock.tick()
    h.clock.tick()
    h.engine.run([focus('c2')])
    h.engine.frame.flush()
    expect(h.engine.focusedId).toBe('c2')
    expect(layerOf(h).scrollLeft).toBe(0)
    h.doc.body.dispatchEvent(pointer('pointerup', 720, 40))
    expect(layerOf(h).scrollLeft).toBeGreaterThan(0)
    h.abort.abort()
  })

  test('the release check belongs to the held pointer and its presentation', () => {
    const h = open(LayoutMode.Floating)
    releasedCapture(h)
    h.doc.body.dispatchEvent(pointer('pointerup', 714, 320, { pointerId: 9 }))
    expect(h.held).toBe('c1')
    h.abort.abort()
    expect(h.clock.pending).toBe(0)
    expect(h.log.reports).toEqual([])
  })

  test('a new press after losing capture settles the first floating drag and owns its own window', () => {
    const h = open(LayoutMode.Floating)
    releasedCapture(h)
    const next = take(h, 'c2')
    next.move(710, 310)
    h.clock.tick()
    h.clock.tick()
    next.up(740, 330)
    expect(rectOf(h, 'c1')).toMatchObject({ x: 700 - GRIP.x, y: 300 - GRIP.y })
    expect(rectOf(h, 'c2')).toMatchObject({ x: 740 - GRIP.x, y: 330 - GRIP.y })
    expect(h.log.reports).toHaveLength(2)
  })

  test('Escape is the drag’s alone, and the click that follows it does nothing', () => {
    const h = open(LayoutMode.Scrolling)
    const { move, up } = take(h, 'c1')
    move(700)
    const key = escape()
    h.doc.body.dispatchEvent(key)
    expect(key.defaultPrevented).toBe(true)
    up(700)
    const click = new FakeEvent('click', { detail: 1 })
    h.part('c1', 'wos-win-bar').dispatchEvent(click)
    expect(click.defaultPrevented).toBe(true)
    const second = escape()
    h.doc.body.dispatchEvent(second)
    expect(second.defaultPrevented).toBe(false)
  })

  test('a drop over its own place changes nothing', () => {
    const h = open(LayoutMode.Scrolling)
    const before = look(h)
    const { from, move, up } = take(h, 'c1')
    move(from.x + 200)
    h.clock.tick()
    expect(hint(h)).toBeNull()
    up(from.x + 200)
    expect(look(h)).toEqual(before)
    expect(h.log.reports).toEqual([])
  })
})

describe('The strip under a held window', () => {
  const maxScroll = (h: ViewHarness) =>
    h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.stripWidth! - WIDTH

  test('scrolls near a side, and takes a window from one end to the other', () => {
    const h = open(LayoutMode.Scrolling)
    const { from, move, up } = take(h, 'c1')
    move(from.x + 20)
    move(WIDTH - 1)
    run(h, 4000)
    expect(layerOf(h).scrollLeft).toBe(maxScroll(h))
    // Once there is no more to see, nothing runs until the pointer moves.
    expect(h.clock.pending).toBe(0)
    // The window is still under the pointer, and the hint is on the desktop.
    expect(pose(h, 'c1').x + GRIP.x * pose(h, 'c1').scale).toBeCloseTo(WIDTH - 1, 6)
    const x = Number.parseFloat(hint(h)!.style.translate!) - layerOf(h).scrollLeft
    expect(x).toBeLessThanOrEqual(WIDTH - 6 - WindowDragConst.HintInsetPx)
    up(WIDTH - 1)
    expect(h.engine.windowIds.at(-1)).toBe('c1')
    expect(h.log.reports).toHaveLength(1)
  })

  test('scrolls as far at 60 frames a second as at 120', () => {
    const scrolled = (hz: number) => {
      const h = open(LayoutMode.Scrolling)
      const { from, move } = take(h, 'c1')
      move(from.x + 20)
      move(WIDTH - 30)
      run(h, 1000, 1000 / hz)
      return layerOf(h).scrollLeft
    }
    expect(scrolled(60)).toBeGreaterThan(300)
    expect(Math.abs(scrolled(60) - scrolled(120))).toBeLessThanOrEqual(1)
  })

  test('stays where it is away from the sides, and in Floating', () => {
    const still = open(LayoutMode.Scrolling)
    const strip = take(still, 'c1')
    strip.move(strip.from.x + 20)
    strip.move(WIDTH - WindowDragConst.EdgeZonePx - 1)
    run(still, 1000)
    expect(layerOf(still).scrollLeft).toBe(0)
    const free = open(LayoutMode.Floating)
    const { move } = take(free, 'c1')
    move(WIDTH - 1)
    run(free, 1000)
    expect(layerOf(free).scrollLeft).toBe(0)
  })

  test('holds still from a press until its release, then goes to the window in front', () => {
    const h = open(LayoutMode.Scrolling)
    const layer = layerOf(h)
    const { from, up } = take(h, 'c2')
    expect(h.engine.focusedId).toBe('c2')
    const { scrollLeft } = h.engine.frame.get().outputs.get(MAIN_OUTPUT)!
    expect(scrollLeft).toBeGreaterThan(0)
    expect(layer.scrollLeft).toBe(0)
    up(from.x)
    expect(layer.scrollLeft).toBe(scrollLeft!)
  })

  test('is the browser’s once that pans it', () => {
    const h = open(LayoutMode.Scrolling)
    take(h, 'c2', { pointerType: 'touch' })
    h.doc.body.dispatchEvent(pointer('pointercancel', 0, 0, { pointerType: 'touch' }))
    expect(layerOf(h).scrollLeft).toBe(0)
    // Nor is the strip still held: the next window in front moves it.
    h.engine.run([focus('c4')])
    h.clock.tick()
    expect(layerOf(h).scrollLeft).toBeGreaterThan(0)
  })

  test('a wheel scrolls it, and the window stays under the pointer', () => {
    const h = open(LayoutMode.Scrolling)
    const { move } = take(h, 'c1')
    move(600, 200)
    h.clock.tick()
    const before = pose(h, 'c1')
    layerOf(h).scrollLeft = 900
    layerOf(h).dispatchEvent(new FakeEvent('scroll'))
    h.clock.tick()
    expect(pose(h, 'c1')).toEqual(before)
    expect(hint(h)).not.toBeNull()
  })
})

describe('Windows that change during a drag', () => {
  test('the keyboard changes the drop bounds without ending the drag', () => {
    const h = open(LayoutMode.Floating, ['c1'])
    const { from, move, up } = take(h, 'c1')
    const x = from.x + 80
    const y = DEFAULT_VIEWPORT.height - 20
    move(x, y)
    const inset = 90
    h.engine.run([viewportTo({ ...DEFAULT_VIEWPORT, keyboardInsetBottom: inset })])
    h.engine.frame.flush()
    const top = DEFAULT_VIEWPORT.height - inset - LayoutConst.TitleBarHeightPx
    expect(h.held).toBe('c1')
    expect(pose(h, 'c1').y).toBe(top)
    up(x, y)
    expect(rectOf(h, 'c1')).toMatchObject({ x: x - GRIP.x, y: top })
    expect(h.log.reports).toHaveLength(1)
    h.abort.abort()
  })

  test('a queued layout change cancels the drag before the release can place it', () => {
    const h = open(LayoutMode.Floating, ['c1', 'c2'])
    const { from, move, up } = take(h, 'c1')
    move(from.x + 100)
    expect(h.held).toBe('c1')
    h.engine.run([layoutTo(LayoutMode.Tiling)])
    up(from.x + 150)
    expect(layerOf(h).dataset.wmMode).toBe(LayoutMode.Tiling)
    expect(h.held).toBeNull()
    expect(h.log.reports).toEqual([])
    expect(h.frameOf('c1').pointerCaptures).toEqual([])
    expect(h.clock.tick()).toBe(0)
    h.abort.abort()
  })

  test('one that opens takes focus, and the drop is worked out again', () => {
    const h = open(LayoutMode.Scrolling, ['c1', 'c2'])
    const { move, up } = take(h, 'c1')
    move(1100)
    h.clock.tick()
    const bar = hint(h)!.style.translate
    h.mount(addWayland('new', SIZE))
    expect(h.held).toBe('c1')
    expect(h.engine.focusedId).toBe('new')
    expect(layerOf(h).scrollLeft).toBe(0)
    expect(hint(h)!.style.translate).toBe(bar)
    up(1100)
    expect(h.engine.windowIds).toEqual(['c2', 'c1', 'new'])
    expect(h.engine.focusedId).toBe('new')
  })

  test('one that closes leaves the held window under the pointer and gives up its place', () => {
    const h = open(LayoutMode.Scrolling, ['c1', 'c2', 'c3'])
    h.engine.run([focus('c2')])
    h.engine.frame.flush()
    const { move, up } = take(h, 'c2')
    move(900, 200)
    h.clock.tick()
    const held = pose(h, 'c2')
    h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'c1' }])
    h.engine.frame.flush()
    const { scale } = held
    expect(pose(h, 'c2').y).toBeCloseTo(held.y, 6)
    expect(pose(h, 'c2').x + GRIP.x * scale).toBeCloseTo(900, 6)
    expect(outline(h)!.style.translate).toBe(`${rectOf(h, 'c2')!.x}px ${rectOf(h, 'c2')!.y}px`)
    up(900, 200)
    expect(h.held).toBeNull()
  })

  /** Everything that can end a drag of `c1` by itself, and the layouts where it does. */
  const ENDINGS: readonly {
    readonly name: string
    readonly in: readonly LayoutModeValue[]
    readonly commands: readonly WmCommand[]
  }[] = [
    {
      name: 'Tiling',
      in: [LayoutMode.Scrolling, LayoutMode.Floating],
      commands: [layoutTo(LayoutMode.Tiling)],
    },
    { name: 'Floating', in: SHARED, commands: [layoutTo(LayoutMode.Floating)] },
    {
      name: 'Scrolling',
      in: [LayoutMode.Tiling, LayoutMode.Floating],
      commands: [layoutTo(LayoutMode.Scrolling)],
    },
    {
      name: 'another desktop size',
      in: LAYOUTS,
      commands: [viewportTo({ ...DEFAULT_VIEWPORT, height: 500 })],
    },
    {
      name: 'a taller desktop with the same usable height',
      in: LAYOUTS,
      commands: [
        viewportTo({
          ...DEFAULT_VIEWPORT,
          height: DEFAULT_VIEWPORT.height + 60,
          keyboardInsetBottom: 60,
        }),
      ],
    },
    {
      name: 'a desktop as small as a phone',
      in: LAYOUTS,
      commands: [viewportTo({ ...DEFAULT_VIEWPORT, width: 390, coarsePointer: true })],
    },
    {
      name: 'a held window that fills the desktop',
      in: LAYOUTS,
      commands: [maximize('c1')],
    },
    { name: 'another window that does', in: SHARED, commands: [maximize('c2')] },
    {
      name: 'a held window that closes',
      in: LAYOUTS,
      commands: [{ kind: WmCommandKind.RemoveWindow, id: 'c1' }],
    },
    {
      name: 'a held window that goes to another output',
      in: LAYOUTS,
      commands: [
        { kind: WmCommandKind.AttachOutput, id: 'side', viewport: DEFAULT_VIEWPORT },
        { kind: WmCommandKind.MoveToOutput, windowId: 'c1', output: 'side' },
      ],
    },
  ]
  const cases = ENDINGS.flatMap((ending) => ending.in.map((layout) => ({ ...ending, layout })))

  for (const { name, layout, commands } of cases) {
    test(`${name} ends a drag in ${layout} for good`, () => {
      for (const pointerType of ['mouse', 'touch']) {
        const h = open(layout)
        const { from, move, up } = take(h, 'c1', { pointerType })
        h.doc.defaultView.runTimers()
        move(from.x + 20)
        // At the side, where a strip that still hears of the pointer goes on scrolling.
        move(WIDTH - 1, 300)
        run(h, 200)
        expect(h.held).toBe('c1')
        h.engine.run(commands)
        h.engine.frame.flush()
        expect(h.held).toBeNull()
        const key = escape()
        h.doc.body.dispatchEvent(key)
        expect(key.defaultPrevented).toBe(false)

        const ended = look(h)
        const { windowIds, focusedId } = h.engine
        expect(ended.frames.some(({ held, style }) => held || style.transform !== '')).toBe(false)
        expect(marks(h, 'wos-wm-outline').concat(marks(h, 'wos-wm-hint'))).toEqual([])
        expect(ended.dragging).toBeUndefined()
        for (const step of [
          () => move(200, 200),
          () => move(WIDTH - 1, 250),
          () => up(WIDTH - 1),
        ]) {
          step()
          run(h, 200)
          expect(look(h)).toEqual(ended)
        }
        expect(h.clock.pending).toBe(0)
        expect(h.log.reports).toEqual([])
        expect(h.engine.windowIds).toEqual(windowIds)
        expect(h.engine.focusedId).toBe(focusedId)
      }
    })
  }

  test('an output that goes away lets go of its window', () => {
    const h = open(LayoutMode.Scrolling)
    const { move, up } = take(h, 'c1')
    move(WIDTH - 1, 300)
    run(h, 100)
    h.abort.abort()
    expect(h.held).toBeNull()
    move(200)
    up(200)
    expect(h.clock.pending).toBe(0)
    expect(h.log.reports).toEqual([])
  })

  test('once a drag ended, the strip is free, and the release leaves it alone', () => {
    const h = open(LayoutMode.Scrolling)
    const { move, up } = take(h, 'c1')
    move(600, 300)
    run(h, 100)
    h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'c1' }, focus('c2')])
    h.engine.frame.flush()
    h.engine.run([focus('c8')])
    h.engine.frame.flush()
    const { scrollLeft } = layerOf(h)
    expect(scrollLeft).toBe(h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.scrollLeft!)
    layerOf(h).scrollLeft = 100
    move(300)
    up(300)
    run(h, 100)
    expect(layerOf(h).scrollLeft).toBe(100)
  })

  test('every window rests where the strip goes when the pointer lets go', () => {
    const h = open(LayoutMode.Scrolling)
    const strip = () => layerOf(h).scrollLeft
    const target = () => h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.scrollLeft!
    /** How far the strip is scrolled where window `id` is at `x` on the page. */
    const scrollAt = (id: string, { x }: { x: number }) => rectOf(h, id)!.x - x
    const atRest = (id: string) => scrollAt(id, h.views.placeOf(id)!.atRest)
    const now = (id: string) => scrollAt(id, h.views.placeOf(id)!.now)
    const front = (id: string) => {
      h.engine.run([focus(id)])
      h.engine.frame.flush()
    }
    const focusWhilePressed = () => {
      front('c1')
      const press = take(h, 'c1')
      front('c8')
      expect(strip()).not.toBe(target())
      expect(atRest('c1')).toBe(target())
      return press
    }
    focusWhilePressed().up(0)
    expect(strip()).toBe(target())

    // The browser pans the strip from there instead.
    const { from } = focusWhilePressed()
    h.doc.body.dispatchEvent(pointer('pointercancel', from.x, from.y))
    expect(atRest('c1')).toBe(strip())
    expect(atRest('c1')).not.toBe(target())

    front('c2')
    const { from: grip, move, up } = take(h, 'c2')
    move(grip.x + 20)
    move(WIDTH - 1, 300)
    run(h, 500)
    expect(strip()).not.toBe(target())
    for (const id of IDS) {
      expect(atRest(id)).toBe(target())
      expect(now(id)).toBe(strip())
    }
    up(WIDTH - 1, 300)
    expect(atRest('c2')).toBe(strip())
    expect(atRest('c2')).toBe(target())
  })

  test('a window that fills the desktop doesn’t drag, nor any under it unless they float', () => {
    const drags = (layout: LayoutModeValue, id: string) => {
      const h = open(layout, ['c1', 'c2'])
      h.engine.run([maximize('c1')])
      h.engine.frame.flush()
      take(h, id).move(600, 300)
      return h.held
    }
    for (const layout of SHARED) {
      expect(drags(layout, 'c1')).toBeNull()
      expect(drags(layout, 'c2')).toBeNull()
    }
    expect(drags(LayoutMode.Floating, 'c1')).toBeNull()
    expect(drags(LayoutMode.Floating, 'c2')).toBe('c2')
  })
})

describe('Alt+Shift and a press anywhere in a window', () => {
  const chord = { altKey: true, shiftKey: true }
  const heard = ['pointerdown', 'pointermove', 'pointerup', 'mousedown', 'click', 'wheel']

  function app(h: ViewHarness, id: string) {
    const canvas = h.frameOf(id).findFirst((el) => el.tagName === 'CANVAS')!
    const events: string[] = []
    for (const type of heard) canvas.addEventListener(type, () => events.push(type))
    const send = (type: string, x: number, init: FakeEventInit = {}) => {
      const event = pointer(type, x, 300, { ...chord, ...init })
      canvas.dispatchEvent(event)
      return event
    }
    const click = (x: number) => {
      send('pointerdown', 300)
      canvas.dispatchEvent(new FakeEvent('mousedown', chord))
      if (x !== 300) send('pointermove', x)
      send('pointerup', x)
      canvas.dispatchEvent(new FakeEvent('click', { ...chord, detail: 1 }))
    }
    return { canvas, events, send, click }
  }

  test('drags it, and the app sees no press', () => {
    for (const layout of LAYOUTS) {
      const h = open(layout, ['c1', 'c2'])
      const { events, click } = app(h, 'c1')
      click(900)
      expect(events).toEqual([])
      expect(h.log.reports).toHaveLength(1)
      expect(h.engine.focusedId).toBe('c1')
    }
  })

  test('without a move it focuses the window, and the app still sees no press', () => {
    const h = open(LayoutMode.Floating, ['c1', 'c2'])
    const { events, click } = app(h, 'c2')
    click(300)
    expect(events).toEqual([])
    expect(h.engine.focusedId).toBe('c2')
    expect(h.log.reports).toEqual([])
    // The next press is the app's again.
    const canvas = h.frameOf('c2').findFirst((el) => el.tagName === 'CANVAS')!
    canvas.dispatchEvent(pointer('pointerdown', 300, 300))
    canvas.dispatchEvent(pointer('pointermove', 320, 300))
    canvas.dispatchEvent(pointer('pointerup', 320, 300))
    expect(events).toEqual(['pointerdown', 'pointermove', 'pointerup'])
  })

  test('after Escape the app hears nothing until the next press', () => {
    const h = open(LayoutMode.Scrolling, ['c1', 'c2'])
    const { events, send } = app(h, 'c1')
    send('pointerdown', 300)
    send('pointermove', 600)
    h.doc.body.dispatchEvent(escape())
    send('pointermove', 620)
    send('pointerup', 620)
    expect(events).toEqual([])
    expect(h.log.reports).toEqual([])
  })

  test('the app hears no wheel until the button is up, and the strip still scrolls', () => {
    for (const layout of [LayoutMode.Scrolling, LayoutMode.Floating]) {
      const h = open(layout, ['c1', 'c2'])
      const { events, send } = app(h, 'c1')
      send('pointerdown', 300)
      expect(send('wheel', 300).defaultPrevented).toBe(false)
      send('pointermove', 600)
      expect(h.held).toBe('c1')
      expect(send('wheel', 600).defaultPrevented).toBe(false)
      h.doc.body.dispatchEvent(escape())
      send('wheel', 600)
      send('pointerup', 600)
      expect(events).toEqual([])
      send('wheel', 600)
      expect(events).toEqual(['wheel'])
    }
  })

  // The first button to come up is a move to the others, but WebKit calls it a release.
  for (const released of ['pointermove', 'pointerup']) {
    test(`with two buttons, the press is over once both are up, the first with a ${released}`, () => {
      for (const x of [300, 600]) {
        const h = open(LayoutMode.Scrolling, ['c1', 'c2'])
        const { canvas, events, send } = app(h, 'c1')
        send('pointerdown', 300)
        if (x !== 300) send('pointermove', x)
        send('pointermove', x, { button: 2, buttons: 3 })
        canvas.dispatchEvent(new FakeEvent('mousedown', { button: 2, detail: 1 }))
        send(released, x, { button: 0, buttons: 2 })
        canvas.dispatchEvent(new FakeEvent('click', { detail: 1 }))
        expect(h.held).toBeNull()
        send('pointermove', x + 10, { button: -1, buttons: 2 })
        send('wheel', x)
        send('pointerup', x, { button: 2, buttons: 0 })
        expect(events).toEqual([])
        send('pointermove', x, { button: -1, buttons: 0 })
        send('pointerdown', x, { altKey: false })
        expect(events).toEqual(['pointermove', 'pointerdown'])
      }
    })
  }

  test('a button that comes up outside the page ends the press with the next move', () => {
    const h = open(LayoutMode.Scrolling, ['c1', 'c2'])
    const { events, send } = app(h, 'c1')
    send('pointerdown', 300)
    send('pointermove', 310, { button: -1, buttons: 0 })
    expect(events).toEqual([])
    send('pointermove', 320, { button: -1, buttons: 0 })
    send('wheel', 320)
    expect(events).toEqual(['pointermove', 'wheel'])
  })

  test('a title bar that is dragged over an app keeps the wheel from it', () => {
    const h = open(LayoutMode.Floating, ['c1', 'c2'])
    const { events, send } = app(h, 'c2')
    const { move, up } = take(h, 'c1')
    send('wheel', 300)
    move(600, 300)
    send('wheel', 600)
    up(600, 300)
    send('wheel', 600)
    expect(events).toEqual(['wheel', 'wheel'])
  })

  test('a touch meanwhile is its own app’s, and the app below still hears no mouse', () => {
    const touch = { pointerType: 'touch', pointerId: 7, altKey: false, shiftKey: false }
    for (const moves of [true, false]) {
      const h = open(LayoutMode.Scrolling, ['c1', 'c2'])
      const under = app(h, 'c1')
      const other = app(h, 'c2')
      under.send('pointerdown', 300)
      other.send('pointerdown', 900, touch)
      other.send('pointerup', 900, touch)
      other.canvas.dispatchEvent(new FakeEvent('mousedown'))
      other.canvas.dispatchEvent(new FakeEvent('click', { detail: 1 }))
      expect(other.events).toEqual(['pointerdown', 'pointerup', 'mousedown', 'click'])
      if (moves) under.send('pointermove', 600)
      expect(h.held).toBe(moves ? 'c1' : null)
      under.send('wheel', 600)
      under.send('pointerup', 300)
      under.canvas.dispatchEvent(new FakeEvent('click', { ...chord, detail: 1 }))
      expect(under.events).toEqual([])
    }
  })

  test('a touch meanwhile leaves the strip where the mouse holds it', () => {
    const h = open(LayoutMode.Scrolling)
    const { send } = app(h, 'c1')
    const other = app(h, 'c4')
    const touch = { pointerType: 'touch', pointerId: 7, altKey: false, shiftKey: false }
    send('pointerdown', 300)
    send('pointermove', 600)
    other.send('pointerdown', 900, touch)
    other.send('pointerup', 900, touch)
    expect(h.engine.focusedId).toBe('c4')
    run(h, 100)
    expect(h.held).toBe('c1')
    expect(layerOf(h).scrollLeft).toBe(0)
  })

  test('is the app’s where its window can’t be dragged, and with other keys or a touch', () => {
    const passes = (
      layout: LayoutModeValue,
      init: FakeEventInit,
      before: readonly WmCommand[] = [],
    ) => {
      const h = open(layout, ['c1', 'c2'])
      h.engine.run(before)
      h.engine.frame.flush()
      const { events, send } = app(h, 'c1')
      const down = send('pointerdown', 300, init)
      expect(down.defaultPrevented).toBe(false)
      return events
    }
    for (const layout of SHARED) {
      expect(passes(layout, {}, [maximize('c2')])).toEqual(['pointerdown'])
    }
    expect(passes(LayoutMode.Scrolling, { ctrlKey: true })).toEqual(['pointerdown'])
    expect(passes(LayoutMode.Scrolling, { shiftKey: false })).toEqual(['pointerdown'])
    expect(passes(LayoutMode.Scrolling, { button: 2, buttons: 2 })).toEqual(['pointerdown'])
    expect(passes(LayoutMode.Scrolling, { pointerType: 'touch' })).toEqual(['pointerdown'])
  })
})

describe('A drag with a second mouse button down', () => {
  /** What a release is while another button is down: in Chromium and Firefox, and in WebKit. */
  const releases = ['pointermove', 'pointerup']
  const cases = LAYOUTS.flatMap((layout) => releases.map((release) => ({ layout, release })))

  /** The left button holds `c1` over `c2`, and the right one goes down too. */
  function chord(layout: LayoutModeValue) {
    const h = open(layout, ['c1', 'c2'])
    const { move, up } = take(h, 'c1')
    move(900, 300)
    const send = (type: string, x: number, button: number, buttons: number) =>
      void h.doc.body.dispatchEvent(pointer(type, x, 300, { button, buttons }))
    send('pointermove', 900, 2, 3)
    return { h, move, up, send }
  }

  /** The windows after a drop there with one button. */
  function dropped(layout: LayoutModeValue) {
    const h = open(layout, ['c1', 'c2'])
    const { move, up } = take(h, 'c1')
    move(900, 300)
    up(900, 300)
    expect(h.log.reports).toHaveLength(1)
    return look(h)
  }

  for (const { layout, release } of cases) {
    test(`goes on when the right one comes up with a ${release}, in ${layout}`, () => {
      const { h, move, up, send } = chord(layout)
      send(release, 900, 2, 1)
      expect(h.held).toBe('c1')
      expect(h.log.reports).toEqual([])
      const { x } = pose(h, 'c1')
      move(860, 300)
      h.clock.tick()
      expect(pose(h, 'c1').x).toBeLessThan(x)
      move(900, 300)
      up(900, 300)
      expect(h.held).toBeNull()
      expect(look(h)).toEqual(dropped(layout))
    })

    test(`drops when the left one comes up first with a ${release}, in ${layout}`, () => {
      const { h, send } = chord(layout)
      send(release, 900, 0, 2)
      expect(h.held).toBeNull()
      expect(look(h)).toEqual(dropped(layout))
      // The right button is still down, and has nothing to hold.
      send('pointermove', 500, -1, 2)
      send('pointerup', 500, 2, 0)
      expect(look(h)).toEqual(dropped(layout))
      expect(h.log.reports).toHaveLength(1)
    })
  }

  for (const layout of LAYOUTS) {
    test(`drops when Firefox on a Mac calls the left one the right with Ctrl down, in ${layout}`, () => {
      const h = open(layout, ['c1', 'c2'])
      take(h, 'c1').move(900, 300)
      const release = { button: 2, buttons: 0, ctrlKey: true }
      h.doc.body.dispatchEvent(pointer('pointerup', 900, 300, release))
      expect(h.held).toBeNull()
      expect(look(h)).toEqual(dropped(layout))
    })
  }

  /** What the app of `c2` hears of a mouse that no element has captured, and of its menu. */
  function below(h: ViewHarness) {
    const canvas = h.frameOf('c2').findFirst((el) => el.tagName === 'CANVAS')!
    const events: string[] = []
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'contextmenu']) {
      canvas.addEventListener(type, () => events.push(type))
    }
    const send = (type: string, button: number, buttons: number) => {
      const event = pointer(type, 900, 300, { button, buttons })
      canvas.dispatchEvent(event)
      return event
    }
    return { events, send }
  }

  for (const layout of LAYOUTS) {
    test(`is never heard by the app below, though the capture ends early, in ${layout}`, () => {
      const { h } = chord(layout)
      const { events, send } = below(h)
      expect(send('contextmenu', 2, 3).defaultPrevented).toBe(true)
      send('pointerup', 2, 1)
      send('pointermove', -1, 1)
      // WebKit calls the second time that the right one goes down a press of its own.
      send('pointerdown', 2, 3)
      send('pointermove', -1, 3)
      expect(h.held).toBe('c1')
      send('pointerup', 0, 2)
      expect(look(h)).toEqual(dropped(layout))
      send('pointermove', -1, 2)
      send('pointerup', 2, 0)
      expect(events).toEqual([])
      send('pointermove', -1, 0)
      expect(send('contextmenu', 2, 2).defaultPrevented).toBe(false)
      expect(events).toEqual(['pointermove', 'contextmenu'])
    })
  }

  test('is not heard by the app below after Escape either, until the button is up', () => {
    const h = open(LayoutMode.Floating, ['c1', 'c2'])
    take(h, 'c1').move(900, 300)
    const { events, send } = below(h)
    h.doc.body.dispatchEvent(escape())
    send('pointermove', -1, 1)
    send('pointerup', 0, 0)
    expect(events).toEqual([])
    send('pointermove', -1, 0)
    expect(events).toEqual(['pointermove'])
  })
})

describe('Dragging a tile', () => {
  const TILES = ['c1', 'c2', 'c3', 'c4'] as const
  const { Left, Right, Down } = Direction

  const tiles = (h: ViewHarness) => TILES.map((id) => rectOf(h, id)!)
  /** The point these shares of the way across and down the tile of `id`. */
  const into = (h: ViewHarness, id: string, across: number, down: number): [number, number] => {
    const { x, y, width, height } = rectOf(h, id)!
    return [x + width * across, y + height * down]
  }
  const drag = (h: ViewHarness, id: string, to: readonly [number, number]) => {
    const { move, up } = take(h, id)
    move(...to)
    run(h, 300)
    return () => up(...to)
  }
  const state = (h: ViewHarness) => Array.from(h.engine.frame.get().windows.values())

  test('holds it small over an outline of its place, and resizes nothing until the drop', () => {
    const h = open(LayoutMode.Tiling, TILES)
    const before = tiles(h)
    const drop = drag(h, 'c1', into(h, 'c4', 0.5, 0.5))
    const [{ x, y, width, height }] = before as [WindowRect]
    const { scale } = pose(h, 'c1')
    expect(width * scale).toBeLessThanOrEqual(WindowDragConst.HeldWidthPx)
    expect(height * scale).toBeLessThanOrEqual(WindowDragConst.HeldHeightPx)
    expect(outline(h)!.style).toMatchObject({
      translate: `${x}px ${y}px`,
      width: `${width}px`,
      height: `${height}px`,
    })
    expect(tiles(h)).toEqual(before)
    expect(h.log.configures).toEqual([])
    drop()
    // Each window whose size changed hears of it once.
    const told = h.log.configures.map(({ id }) => id)
    expect(told.toSorted()).toEqual(['c1', 'c4'])
  })

  test('the middle of another trades places, and both places say so', () => {
    const h = open(LayoutMode.Tiling, TILES)
    const other = rectOf(h, 'c4')!
    const mine = rectOf(h, 'c1')!
    const drop = drag(h, 'c1', into(h, 'c4', 0.5, 0.5))
    expect(hint(h)!.style).toMatchObject({
      translate: `${other.x}px ${other.y}px`,
      width: `${other.width}px`,
      height: `${other.height}px`,
    })
    expect(outline(h)!.classList.contains('is-trading')).toBe(true)
    drop()
    expect(rectOf(h, 'c1')).toEqual(other)
    expect(rectOf(h, 'c4')).toEqual(mine)
    expect(h.engine.focusedId).toBe('c1')
    const said = layerOf(h).findFirst((el) => el.className === 'wos-wm-announcement')!
    expect(said.textContent).toBe('c1 swapped with c4')
  })

  test('a side of another takes that half of it', () => {
    const h = open(LayoutMode.Tiling, TILES)
    const { x, y, width, height } = rectOf(h, 'c4')!
    const drop = drag(h, 'c2', into(h, 'c4', 0.5, 0.8))
    const shown = hint(h)!.style
    expect(Number.parseFloat(shown.height!)).toBeLessThan(height / 2)
    expect(shown).toMatchObject({ width: `${width}px` })
    expect(shown.translate).toBe(`${x}px ${y + height - Number.parseFloat(shown.height!)}px`)
    expect(outline(h)!.classList.contains('is-trading')).toBe(false)
    drop()
    const [above, below] = [rectOf(h, 'c4')!, rectOf(h, 'c2')!]
    expect(below).toMatchObject({ x: above.x, width: above.width })
    expect(below.y).toBe(above.y + above.height + LayoutConst.DesktopGapPx)
    expect(Math.abs(above.height - below.height)).toBeLessThanOrEqual(1)
  })

  test('an edge of the desktop takes half of it, just where the hint is', () => {
    const h = open(LayoutMode.Tiling, TILES)
    const drop = drag(h, 'c4', [2, 360])
    const { width, height, translate } = hint(h)!.style
    drop()
    const rect = rectOf(h, 'c4')!
    expect({ translate, width, height }).toEqual({
      translate: `${rect.x}px ${rect.y}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    })
    expect(Math.abs(rect.width - (WIDTH - 3 * LayoutConst.DesktopGapPx) / 2)).toBeLessThanOrEqual(1)
  })

  test('a title bar by the top edge can be picked up and let go without a change', () => {
    const h = open(LayoutMode.Tiling, TILES)
    const before = look(h)
    const { from, move, up } = take(h, 'c1')
    move(from.x + 30, from.y - 4)
    run(h, 300)
    expect(h.held).toBe('c1')
    expect(hint(h)).toBeNull()
    up(from.x + 30, from.y - 4)
    expect(look(h)).toEqual(before)
    expect(h.log.reports).toEqual([])
  })

  test('where the window already is, there is no hint and nothing to drop', () => {
    const h = open(LayoutMode.Tiling, ['c1', 'c2'])
    const before = look(h)
    const drop = drag(h, 'c2', into(h, 'c1', 0.95, 0.5))
    expect(hint(h)).toBeNull()
    drop()
    expect(look(h)).toEqual(before)
    const alone = open(LayoutMode.Tiling, ['c1'])
    drag(alone, 'c1', [2, 300])()
    expect(alone.log.reports).toEqual([])
  })

  test('a drag, a shortcut and a command end in the same state', () => {
    const ended = (act: (h: ViewHarness) => void) => {
      const h = open(LayoutMode.Tiling, TILES)
      act(h)
      return state(h)
    }
    const place = (to: Destination): WmCommand => ({ kind: WmCommandKind.Place, id: 'c1', to })
    const beside = (side: DirectionValue) =>
      place({ kind: DestinationKind.Beside, windowId: 'c3', side })
    const same: readonly {
      readonly to: (h: ViewHarness) => readonly [number, number]
      readonly commands: readonly WmCommand[]
    }[] = [
      {
        // Of the two on its right, the one that was used last.
        to: (h) => into(h, 'c3', 0.5, 0.5),
        commands: [
          { kind: WmCommandKind.Swap, id: 'c1', other: 'c3' },
          { kind: WmCommandKind.Step, id: 'c1', direction: Right },
        ],
      },
      { to: (h) => into(h, 'c3', 0.02, 0.5), commands: [beside(Left)] },
      { to: (h) => into(h, 'c3', 0.5, 0.8), commands: [beside(Down)] },
      {
        to: () => [WIDTH - 3, 300],
        commands: [place({ kind: DestinationKind.Region, region: Region.RightHalf })],
      },
    ]
    for (const { to, commands } of same) {
      const dragged = ended((h) => drag(h, 'c1', to(h))())
      expect(dragged).not.toEqual(ended(() => {}))
      for (const command of commands) {
        expect(ended((h) => h.engine.run([command]))).toEqual(dragged)
      }
    }
  })

  test('tiles that change under it are aimed at as they are then', () => {
    const h = open(LayoutMode.Tiling, TILES)
    // By the right side of `c3`, which is nearer to its bottom once it gets the place of `c4`.
    const drop = drag(h, 'c1', [900, 650])
    const { x: aimed } = rectOf(h, 'c3')!
    expect(Number.parseFloat(hint(h)!.style.translate!)).toBeGreaterThan(aimed)
    h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'c4' }])
    h.engine.frame.flush()
    expect(h.held).toBe('c1')
    const { x, width } = rectOf(h, 'c3')!
    expect(Number.parseFloat(hint(h)!.style.translate!)).toBe(x)
    expect(hint(h)!.style.width).toBe(`${width}px`)
    drop()
    expect(h.log.reports.map(({ command }) => command)).toEqual([
      {
        kind: WmCommandKind.Place,
        id: 'c1',
        to: { kind: DestinationKind.Beside, windowId: 'c3', side: Down },
      },
    ])
  })

  test('its own place changing size leaves it as small, and still under the pointer', () => {
    for (const moving of [false, true]) {
      const h = open(LayoutMode.Tiling, ['c1', 'c2'])
      h.doc.defaultView.prefersReducedMotion = !moving
      const { move } = take(h, 'c1')
      move(900, 300)
      run(h, 1000)
      const grip = () => {
        const { x, y, scale } = pose(h, 'c1')
        const { width, height } = rectOf(h, 'c1')!
        return {
          across: (900 - x) / (width * scale),
          down: (300 - y) / (height * scale),
          width: width * scale,
          height: height * scale,
        }
      }
      const before = grip()
      const size = rectOf(h, 'c1')!
      h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'c2' }])
      h.engine.frame.flush()
      expect(rectOf(h, 'c1')!.width).toBeGreaterThan(size.width)
      // It is as wide as before at once, and then eases to the size it is held at.
      if (moving) expect(grip().width).toBeCloseTo(before.width, 6)
      run(h, 1000)
      const after = grip()
      expect(after.across).toBeCloseTo(before.across, 6)
      expect(after.down).toBeCloseTo(before.down, 6)
      expect(after.width).toBeLessThanOrEqual(WindowDragConst.HeldWidthPx + 0.01)
      expect(after.height).toBeLessThanOrEqual(WindowDragConst.HeldHeightPx + 0.01)
      expect(h.clock.pending).toBe(0)
    }
  })
})

describe('Dragging a floating window', () => {
  test('shows a target only near an edge, then places the window once on release', () => {
    const h = createViews({ layout: LayoutMode.Floating })
    h.mount(addTerminal('c1'))
    const before = rectOf(h, 'c1')
    const { move, up } = take(h, 'c1')
    move(4, 300)
    h.clock.tick()
    expect(hint(h)!.style).toMatchObject({ translate: '0px 0px', width: '640px', height: '720px' })
    move(400, 300)
    h.clock.tick()
    expect(hint(h)).toBeNull()
    expect(outline(h)).toBeNull()
    move(WIDTH - 3, 2)
    h.clock.tick()
    expect(hint(h)!.style).toMatchObject({
      translate: '640px 0px',
      width: '640px',
      height: '360px',
    })
    expect(rectOf(h, 'c1')).toEqual(before)
    expect(h.log.reports).toEqual([])
    up(WIDTH - 3, 2)
    expect(hint(h)).toBeNull()
    expect(rectOf(h, 'c1')).toEqual({ x: 640, y: 0, width: 640, height: 360 })
    expect(h.log.reports).toHaveLength(1)
    expect(h.log.reports[0]!.command).toMatchObject({
      to: { kind: DestinationKind.Region, region: Region.TopRightQuarter },
    })
  })

  test('a new size limit updates the hint even when the held window stays the same size', () => {
    const h = open(LayoutMode.Floating, ['c1'])
    const before = rectOf(h, 'c1')
    const { move, up } = take(h, 'c1')
    move(WIDTH - 3, 300)
    h.clock.tick()
    expect(hint(h)!.style.width).toBe('640px')
    h.engine.run([
      { kind: WmCommandKind.UpdateWindow, id: 'c1', contentConstraints: { maxWidth: 520 } },
    ])
    h.engine.frame.flush()
    expect(rectOf(h, 'c1')).toEqual(before)
    expect(hint(h)!.style).toMatchObject({ translate: '760px 0px', width: '520px' })
    up(WIDTH - 3, 300)
    expect(h.log.configures.at(-1)).toMatchObject({ id: 'c1', width: 520 })
  })

  test('pointer cancellation clears the snap target and ignores a late release', () => {
    const h = open(LayoutMode.Floating, ['c1'])
    const before = rectOf(h, 'c1')
    const { move, up } = take(h, 'c1')
    move(2, 4)
    h.clock.tick()
    expect(hint(h)).not.toBeNull()
    h.doc.body.dispatchEvent(pointer('pointercancel', 2, 4))
    expect(hint(h)).toBeNull()
    expect(outline(h)).toBeNull()
    up(2, 4)
    h.clock.tick()
    expect(h.held).toBeNull()
    expect(rectOf(h, 'c1')).toEqual(before)
    expect(h.log.reports).toEqual([])
  })

  test('keeps its size, with no outline or hint, and moves once', () => {
    const h = open(LayoutMode.Floating, ['c1', 'c2'])
    const start = rectOf(h, 'c1')!
    const { from, move, up } = take(h, 'c1')
    move(from.x + 50, from.y + 40)
    h.clock.tick()
    expect(pose(h, 'c1')).toEqual({ x: start.x + 50, y: start.y + 40, scale: 1 })
    expect(layerOf(h).children.some((el) => /outline|hint/.test(el.className))).toBe(false)
    expect(rectOf(h, 'c1')).toEqual(start)
    up(from.x + 60, from.y + 45)
    expect(rectOf(h, 'c1')).toEqual({ ...start, x: start.x + 60, y: start.y + 45 })
    expect(h.log.reports.map(({ command }) => command)).toEqual([
      {
        kind: WmCommandKind.Place,
        id: 'c1',
        to: { kind: DestinationKind.Position, x: start.x + 60, y: start.y + 45 },
      },
    ])
    const said = layerOf(h).findFirst((el) => el.className === 'wos-wm-announcement')!
    expect(said.textContent).toBe('c1 moved')
  })

  test('stops where its title bar would leave, and comes back with the pointer', () => {
    const h = open(LayoutMode.Floating, ['c1'])
    const start = rectOf(h, 'c1')!
    const { from, move } = take(h, 'c1')
    move(from.x, -300)
    h.clock.tick()
    expect(pose(h, 'c1')).toEqual({ x: start.x, y: 0, scale: 1 })
    move(from.x, from.y - start.y + 10)
    h.clock.tick()
    expect(pose(h, 'c1').y).toBe(10)
  })

  test('an app’s own request drags from where it was pressed, also after 8 px', () => {
    const h = open(LayoutMode.Floating, ['c1'])
    const start = rectOf(h, 'c1')!
    const canvas = h.frameOf('c1').findFirst((el) => el.tagName === 'CANVAS')!
    canvas.dispatchEvent(pointer('pointerdown', 500, 400))
    canvas.dispatchEvent(pointer('pointermove', 504, 400))
    expect(h.views.adopt('c1', null)).toBe(true)
    expect(h.held).toBeNull()
    canvas.dispatchEvent(pointer('pointermove', 530, 410))
    expect(h.held).toBe('c1')
    canvas.dispatchEvent(pointer('pointerup', 530, 410))
    expect(rectOf(h, 'c1')).toEqual({ ...start, x: start.x + 30, y: start.y + 10 })
    // One that asks late, with the pointer already away, holds the window at once.
    canvas.dispatchEvent(pointer('pointerdown', 500, 400))
    canvas.dispatchEvent(pointer('pointermove', 540, 400))
    expect(h.views.adopt('c1', null)).toBe(true)
    expect(h.held).toBe('c1')
  })
})

describe('A drag on a touch screen', () => {
  const touch = { pointerType: 'touch' }

  function openTerminals(front: string): ViewHarness {
    const h = createViews({ layout: LayoutMode.Scrolling })
    for (const id of ['t1', 't2', 't3']) h.mount(addTerminal(id))
    h.engine.run([focus(front)])
    h.engine.frame.flush()
    return h
  }

  /** A finger on the title bar of a terminal behind another. The browser captures it there. */
  function touchTitle() {
    const h = openTerminals('t1')
    const finger = take(h, 't2', { ...touch, pointerId: 5 })
    h.part('t2', 'wos-win-bar').setPointerCapture(5)
    const hover = () => {
      const { x, y } = finger.from
      const mouse = { pointerId: 1, buttons: 0 }
      h.doc.body.dispatchEvent(pointer('pointermove', x + 300, y + 200, mouse))
    }
    return { h, finger, hover }
  }

  test('a held window stays under the finger if the mouse hovers elsewhere', () => {
    const poses = [false, true].map((hovers) => {
      const { h, hover } = touchTitle()
      if (hovers) hover()
      h.doc.defaultView.runTimers()
      expect(h.held).toBe('t2')
      h.clock.tick()
      return pose(h, 't2')
    })
    expect(poses[1]).toEqual(poses[0]!)
  })

  test('a tap on a title bar focuses the terminal if the mouse hovers meanwhile', () => {
    const { h, finger, hover } = touchTitle()
    hover()
    finger.up(finger.from.x)
    expect(h.engine.focusedId).toBe('t2')
  })

  test('starts with a hold, and brings the window to the front on release', () => {
    const h = openTerminals('t1')
    const { from, move, up } = take(h, 't2', touch)
    expect(h.engine.focusedId).toBe('t1')
    h.doc.defaultView.runTimers()
    expect(h.held).toBe('t2')
    // The touch stays with the title bar it began on.
    expect(h.frameOf('t2').pointerCaptures).toEqual([])
    move(40)
    h.clock.tick()
    up(40)
    expect(from.x).toBeGreaterThan(40)
    expect(h.engine.windowIds).toEqual(['t2', 't1', 't3'])
    expect(h.engine.focusedId).toBe('t2')
    expect(layerOf(h).scrollLeft).toBe(0)
  })

  test('brings no window to the front once it ended', () => {
    const ends: readonly ((h: ViewHarness) => void)[] = [
      (h) => h.engine.run([layoutTo(LayoutMode.Tiling)]),
      (h) => h.engine.run([maximize('t3')]),
      (h) => h.doc.body.dispatchEvent(escape()),
    ]
    for (const end of ends) {
      const h = openTerminals('t3')
      const { move, up } = take(h, 't2', touch)
      h.doc.defaultView.runTimers()
      move(300)
      expect(h.held).toBe('t2')
      end(h)
      h.engine.frame.flush()
      const ended = look(h)
      up(300)
      run(h, 100)
      expect(look(h)).toEqual(ended)
      expect(h.engine.focusedId).toBe('t3')
    }
  })
})

describe('The motion of a drag', () => {
  const animated = (layout: LayoutModeValue, ids?: readonly string[]) => {
    const h = open(layout, ids)
    h.doc.defaultView.prefersReducedMotion = false
    return h
  }
  const running = (el: FakeElement) =>
    el.animations.filter(({ playState }) => playState === 'running')

  test('the window shrinks under the pointer, then frames stop', () => {
    const h = animated(LayoutMode.Scrolling)
    const { move } = take(h, 'c1')
    move(300, 200)
    expect(pose(h, 'c1').scale).toBe(1)
    run(h, 48)
    const { scale } = pose(h, 'c1')
    expect(scale).toBeLessThan(1)
    run(h, 1000)
    expect(pose(h, 'c1').scale).toBeLessThan(scale)
    expect(h.clock.pending).toBe(0)
  })

  test('a window that is picked up as it opens follows the pointer from where it is drawn', () => {
    for (const layout of [LayoutMode.Floating, LayoutMode.Scrolling, LayoutMode.Tiling]) {
      const h = animated(layout, ['c1'])
      h.mount(addTerminal('t1'))
      const frame = h.frameOf('t1')
      const rect = rectOf(h, 't1')!
      const stillToRise = 4
      const left = rect.x - layerOf(h).scrollLeft
      const box = { width: rect.width, height: rect.height, left, top: rect.y + stillToRise }
      frame.getBoundingClientRect = () => box
      const { from, move } = take(h, 't1')
      move(from.x + 10, from.y + 20)
      expect(h.held).toBe('t1')
      expect(pose(h, 't1')).toEqual({ x: left + 10, y: rect.y + stillToRise + 20, scale: 1 })
      // The rest of the rise would draw over that. The window goes on fading in.
      expect(running(frame).map(({ keyframes }) => keyframes)).toEqual([
        [{ opacity: 0 }, { opacity: 1 }],
      ])
    }
  })

  test('a drop slides every window to its place, the dropped one from where it was held', () => {
    const h = animated(LayoutMode.Scrolling)
    const { move, up } = take(h, 'c1')
    move(1000, 200)
    run(h, 1000)
    const held = pose(h, 'c1')
    const before = IDS.map((id) => rectOf(h, id)!.x)
    up(1000, 200)
    const after = h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.scrollLeft!
    expect(layerOf(h).scrollLeft).toBe(after)
    expect(layerOf(h).scrollBehavior).toBe('instant')
    const c1 = h.frameOf('c1')
    const start = POSE_RE.exec(String(running(c1)[0]!.keyframes[0]!.transform))!
    expect(rectOf(h, 'c1')!.x - after + Number(start[1])).toBeCloseTo(held.x, 6)
    expect(rectOf(h, 'c1')!.y + Number(start[2])).toBeCloseTo(held.y, 6)
    expect(Number(start[3])).toBeCloseTo(held.scale, 6)
    expect(c1.classList.contains('is-landing')).toBe(true)
    expect(c1.classList.contains('is-held')).toBe(false)
    for (const [i, id] of IDS.entries()) {
      if (id === 'c1') continue
      const [slide] = running(h.frameOf(id))
      const from = Number.parseFloat(
        String(slide!.keyframes[0]!.transform).slice('translate('.length),
      )
      expect(rectOf(h, id)!.x - after + from).toBe(before[i]!)
    }
    running(c1)[0]!.finish()
    expect(c1.classList.contains('is-landing')).toBe(false)
  })

  test('an earlier sibling can take the next drag while the previous window lands', () => {
    const h = animated(LayoutMode.Floating, ['c1', 'c2'])
    const next = h.frameOf('c1')
    const previous = h.frameOf('c2')
    const first = take(h, 'c2')
    first.move(2, 300)
    first.up(2, 300)
    const [landing] = running(previous)
    const second = take(h, 'c1')
    second.move(2, 300)
    h.clock.tick()
    const siblings = layerOf(h).children
    expect(siblings.indexOf(next)).toBeLessThan(siblings.indexOf(previous))
    expect(previous.classList.contains('is-landing')).toBe(true)
    expect(previous.classList.contains('is-held')).toBe(false)
    expect(next.classList.contains('is-held')).toBe(true)
    expect(hint(h)).not.toBeNull()
    landing!.finish()
    expect(previous.classList.contains('is-landing')).toBe(false)
    expect(h.held).toBe('c1')
    expect(hint(h)).not.toBeNull()
    second.up(2, 300)
    expect(hint(h)).toBeNull()
  })

  test('a window that lands can be taken again', () => {
    const h = animated(LayoutMode.Scrolling)
    const first = take(h, 'c1')
    first.move(1000, 200)
    run(h, 1000)
    first.up(1000, 200)
    const c1 = h.frameOf('c1')
    const [landing] = running(c1)
    take(h, 'c1').move(600, 200)
    expect(h.held).toBe('c1')
    expect(landing!.playState).toBe('idle')
    expect(c1.classList.contains('is-landing')).toBe(false)
  })

  test('a held column hidden by a workspace switch releases without a landing slide', () => {
    const h = animated(LayoutMode.Scrolling, ['c1', 'c2', 'c3'])
    const first = h.frameOf('c1')
    const { move, up } = take(h, 'c1')
    move(700, 300)
    h.clock.tick()
    expect(h.held).toBe('c1')
    h.engine.run([
      { kind: WmCommandKind.CreateWorkspace, output: MAIN_OUTPUT, workspaceId: 'other' },
    ])
    h.engine.frame.flush()
    expect(h.held).toBeNull()
    expect(first.hidden).toBe(true)
    expect(first.classList.contains('is-held')).toBe(false)
    expect(first.classList.contains('is-landing')).toBe(false)
    expect(running(first)).toHaveLength(0)
    up(700, 300)
    expect(h.log.reports).toEqual([])
  })

  test('one that closes while it is held fades where it is', () => {
    const h = animated(LayoutMode.Scrolling, ['c1', 'c2'])
    const { move } = take(h, 'c1')
    move(700, 300)
    run(h, 1000)
    const c1 = h.frameOf('c1')
    const { transform } = c1.style
    h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'c1' }])
    h.engine.frame.flush()
    expect(c1.style.transform).toBe(transform!)
    expect(c1.classList.contains('is-held')).toBe(true)
    expect(c1.classList.contains('is-leaving')).toBe(true)
    expect(h.held).toBeNull()
    expect(running(c1).at(-1)!.keyframes).toEqual([{ opacity: 1 }, { opacity: 0 }])
  })

  test('the hint on a tile slides to the next one, but not out of nowhere', () => {
    const h = animated(LayoutMode.Tiling)
    const { from, move } = take(h, 'c1')
    const middle = (id: string) => {
      const { x, y, width, height } = rectOf(h, id)!
      return [x + width / 2, y + height / 2] as const
    }
    const slides = () => hint(h)!.classList.contains('is-sliding')
    move(...middle('c4'))
    expect(slides()).toBe(false)
    move(...middle('c3'))
    h.clock.tick()
    expect(slides()).toBe(true)
    move(from.x, from.y)
    h.clock.tick()
    expect(hint(h)).toBeNull()
    move(...middle('c3'))
    h.clock.tick()
    expect(slides()).toBe(false)
  })

  test('the hint slides between places, but not while the strip scrolls', () => {
    const h = animated(LayoutMode.Scrolling)
    const { move } = take(h, 'c1')
    const slides = () => hint(h)!.classList.contains('is-sliding')
    move(700)
    expect(slides()).toBe(false)
    move(720)
    h.clock.tick()
    expect(slides()).toBe(true)
    move(WIDTH - 10)
    run(h, 200)
    expect(slides()).toBe(false)
  })
})
