import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  LayoutConst,
  LayoutMode,
  MAIN_OUTPUT,
  ResizeEdge,
  ShellMode,
  WindowStateKey,
  WmCommandKind,
  type AddWindowCommand,
  type LayoutModeValue,
  type ViewportMetrics,
  type WindowStateKeyValue,
  type WmCommand,
} from '../../../src/wm'
import { addTerminal, addWayland, createEngine, MOBILE_VIEWPORT, rectOf } from './harness'

const SIZE = { width: 320, height: 240 }
const FRAME = { width: 320, height: 240 + LayoutConst.TitleBarHeightPx }

const setLayout = (layout: LayoutModeValue): WmCommand => ({
  kind: WmCommandKind.SetLayout,
  output: MAIN_OUTPUT,
  layout,
})

const setViewport = (viewport: ViewportMetrics): WmCommand => ({
  kind: WmCommandKind.SetViewport,
  output: MAIN_OUTPUT,
  viewport,
})

const toggle = (state: WindowStateKeyValue): WmCommand => ({
  kind: WmCommandKind.ToggleState,
  id: 'wl',
  state,
})

const commit = (width: number, height: number): WmCommand => ({
  kind: WmCommandKind.CommitSize,
  id: 'wl',
  width,
  height,
})

const resizeBy = (dx: number, dy: number): readonly WmCommand[] => [
  { kind: WmCommandKind.BeginResize, id: 'wl', edge: ResizeEdge.BottomRight },
  { kind: WmCommandKind.PointerDelta, dx, dy },
  { kind: WmCommandKind.EndInteraction },
]

const moveBy = (dx: number, dy: number): readonly WmCommand[] => [
  { kind: WmCommandKind.BeginMove, id: 'wl' },
  { kind: WmCommandKind.PointerDelta, dx, dy },
  { kind: WmCommandKind.EndInteraction },
]

/** A window `wl` whose client takes every size it is configured to, once `answer()` runs. */
function withClient(layout: LayoutModeValue, extra: Partial<AddWindowCommand> = {}) {
  const h = createEngine({ layout })
  const asked = () => h.log.configures.findLast((call) => call.id === 'wl')!
  const answer = () => h.engine.run([commit(asked().width, asked().height)])
  /** Runs commands, then lets the client answer. */
  const settle = (...commands: readonly WmCommand[]) => {
    h.engine.run(commands)
    answer()
  }
  settle(addWayland('wl', SIZE, extra))
  return { h, asked, answer, settle, rect: () => rectOf(h, 'wl')! }
}

describe('A window that comes back to Floating', () => {
  const trips: readonly {
    readonly name: string
    readonly away: WmCommand
    readonly back: WmCommand
  }[] = [
    {
      name: 'Tiling',
      away: setLayout(LayoutMode.Tiling),
      back: setLayout(LayoutMode.Floating),
    },
    {
      name: 'Scrolling',
      away: setLayout(LayoutMode.Scrolling),
      back: setLayout(LayoutMode.Floating),
    },
    {
      name: 'maximize',
      away: toggle(WindowStateKey.Maximized),
      back: toggle(WindowStateKey.Maximized),
    },
    {
      name: 'full screen',
      away: toggle(WindowStateKey.Fullscreen),
      back: toggle(WindowStateKey.Fullscreen),
    },
    {
      name: 'Console mode',
      away: { kind: WmCommandKind.SetShell, shell: ShellMode.Console },
      back: { kind: WmCommandKind.SetShell, shell: ShellMode.Desktop },
    },
    {
      name: 'a phone viewport',
      away: setViewport(MOBILE_VIEWPORT),
      back: setViewport(DEFAULT_VIEWPORT),
    },
  ]

  for (const { name, away, back } of trips) {
    test(`has its own size and place after ${name}`, () => {
      const c = withClient(LayoutMode.Floating)
      const own = c.rect()
      expect(own).toMatchObject(FRAME)
      c.settle(away)
      expect(c.rect()).not.toEqual(own)
      c.settle(back)
      expect(c.rect()).toEqual(own)
      expect(c.asked()).toMatchObject(SIZE)
    })

    test(`is not resized by a late answer to ${name}`, () => {
      const c = withClient(LayoutMode.Floating)
      const own = c.rect()
      c.h.engine.run([away])
      const late = c.asked()
      c.h.engine.run([back])
      c.h.engine.run([commit(late.width, late.height)])
      expect(c.asked()).toMatchObject(SIZE)
      c.answer()
      expect(c.rect()).toEqual(own)
      // The late size left nothing behind for the next trip either.
      c.settle(away)
      c.settle(back)
      expect(c.rect()).toEqual(own)
    })
  }

  test('has the size it mapped with when it never floated', () => {
    for (const layout of [LayoutMode.Tiling, LayoutMode.Scrolling]) {
      const c = withClient(layout)
      expect(c.rect().height).toBeGreaterThan(FRAME.height)
      c.settle(setLayout(LayoutMode.Floating))
      expect(c.rect()).toMatchObject(FRAME)
    }
  })

  test('ignores sizes its client picked inside a tile', () => {
    const c = withClient(LayoutMode.Floating)
    const own = c.rect()
    c.settle(setLayout(LayoutMode.Tiling))
    c.h.engine.run([commit(800, 600)])
    c.settle(setLayout(LayoutMode.Floating))
    expect(c.rect()).toEqual(own)
  })

  test('keeps the size its client last picked while floating', () => {
    const c = withClient(LayoutMode.Floating)
    const { x, y } = c.rect()
    const grown = { x, y, width: 500, height: 300 + LayoutConst.TitleBarHeightPx }
    for (const layout of [LayoutMode.Tiling, LayoutMode.Scrolling]) {
      c.h.engine.run([commit(500, 300)])
      expect(c.rect()).toEqual(grown)
      c.settle(setLayout(layout))
      c.settle(setLayout(LayoutMode.Floating))
      expect(c.rect()).toEqual(grown)
      // After the trip its client is free to pick again.
      c.h.engine.run([commit(SIZE.width, SIZE.height)])
      expect(c.asked()).toMatchObject(SIZE)
    }
  })

  test('keeps the size and place the user gave it', () => {
    const c = withClient(LayoutMode.Floating)
    const start = c.rect()
    c.settle(...resizeBy(90, 40))
    c.settle(...moveBy(-70, 25))
    const placed = {
      x: start.x - 70,
      y: start.y + 25,
      width: start.width + 90,
      height: start.height + 40,
    }
    expect(c.rect()).toEqual(placed)
    c.settle(setLayout(LayoutMode.Tiling))
    c.settle(setLayout(LayoutMode.Floating))
    expect(c.rect()).toEqual(placed)
  })

  test('moving a window does not pin its size', () => {
    const c = withClient(LayoutMode.Floating)
    c.settle(...moveBy(-70, 25))
    const { x, y } = c.rect()
    c.h.engine.run([commit(500, 300)])
    c.settle(setLayout(LayoutMode.Tiling))
    c.settle(setLayout(LayoutMode.Floating))
    expect(c.rect()).toEqual({ x, y, width: 500, height: 300 + LayoutConst.TitleBarHeightPx })
  })

  test('respects size limits its client set while tiled', () => {
    const limits: WmCommand = {
      kind: WmCommandKind.UpdateWindow,
      id: 'wl',
      constraints: { minWidth: 360, maxHeight: 250 },
    }
    for (const arrange of [[], resizeBy(-40, 100)]) {
      const c = withClient(LayoutMode.Floating)
      c.settle(...arrange)
      c.settle(setLayout(LayoutMode.Tiling), limits)
      c.settle(setLayout(LayoutMode.Floating))
      expect(c.rect()).toMatchObject({ width: 360, height: 250 })
      expect(c.asked()).toMatchObject({ width: 360, height: 250 - LayoutConst.TitleBarHeightPx })
    }
  })

  test('keeps the size the user gave it when it changes output', () => {
    const c = withClient(LayoutMode.Floating)
    c.settle(...resizeBy(90, 40))
    const { width, height } = c.rect()
    c.settle(
      { kind: WmCommandKind.AttachOutput, id: 'popout', viewport: DEFAULT_VIEWPORT },
      { kind: WmCommandKind.MoveToOutput, windowId: 'wl', output: 'popout' },
    )
    expect(c.rect()).toMatchObject({ width, height })
  })

  test('a snapshot taken while tiled restores the floating size, not the tile', () => {
    const restoreKey = 'wl:foot:0'
    const a = withClient(LayoutMode.Floating, { restoreKey })
    a.settle(...moveBy(-70, 25))
    const own = a.rect()
    a.settle(setLayout(LayoutMode.Tiling))
    const floated = JSON.parse(JSON.stringify(a.h.engine.serialize())) as unknown
    const never = withClient(LayoutMode.Tiling, { restoreKey }).h.engine.serialize()
    expect(never.windows[0]!.rect).toBeNull()

    const restored = (snapshot: unknown) => {
      const b = withClient(LayoutMode.Floating)
      b.h.engine.run([
        { kind: WmCommandKind.RemoveWindow, id: 'wl' },
        { kind: WmCommandKind.Restore, snapshot },
      ])
      b.settle(addWayland('wl', SIZE, { restoreKey }))
      expect(b.h.engine.layoutOf(MAIN_OUTPUT)).toBe(LayoutMode.Tiling)
      b.settle(setLayout(LayoutMode.Floating))
      return b.rect()
    }
    expect(restored(floated)).toEqual(own)
    expect(restored(never)).toMatchObject(FRAME)
  })
})

describe('A work area that shrinks under a floating window', () => {
  const small: ViewportMetrics = { ...DEFAULT_VIEWPORT, width: 500, height: 300 }
  const edge = {
    x: small.width - LayoutConst.MinVisibleTitlePx,
    y: small.height - LayoutConst.TitleBarHeightPx,
  }

  test('keeps its title bar within reach and puts it back when the area grows', () => {
    for (const add of [addWayland('wl', SIZE), addTerminal('wl')]) {
      const h = createEngine()
      h.engine.run([add])
      h.engine.run(moveBy(5000, 5000))
      const placed = rectOf(h, 'wl')!
      h.engine.run([setViewport(small)])
      expect(rectOf(h, 'wl')).toEqual({ ...placed, ...edge })
      h.engine.run([setViewport(DEFAULT_VIEWPORT)])
      expect(rectOf(h, 'wl')).toEqual(placed)
    }
  })

  test('reaches a window that comes back from Tiling', () => {
    const c = withClient(LayoutMode.Floating)
    c.settle(...moveBy(5000, 5000))
    c.settle(setLayout(LayoutMode.Tiling))
    c.settle(setViewport(small))
    c.settle(setLayout(LayoutMode.Floating))
    expect(c.rect()).toEqual({ ...edge, ...FRAME })
  })

  test('a drag starts from where the window is drawn', () => {
    const c = withClient(LayoutMode.Floating)
    c.settle(...moveBy(5000, 5000))
    c.h.engine.run([setViewport(small)])
    c.h.engine.run(moveBy(-30, -20))
    expect(c.rect()).toEqual({ x: edge.x - 30, y: edge.y - 20, ...FRAME })
  })
})
