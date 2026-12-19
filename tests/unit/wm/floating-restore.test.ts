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
  type ConfigureSerial,
  type LayoutModeValue,
  type ResizeEdgeValue,
  type ViewportMetrics,
  type WindowConstraints,
  type WindowRect,
  type WindowStateKeyValue,
  type WmCommand,
} from '../../../src/wm'
import {
  addTerminal,
  addWayland,
  commitSize,
  createEngine,
  MOBILE_VIEWPORT,
  moveBy,
  rectOf,
} from './harness'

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

const resizeBy = (dx: number, dy: number): readonly WmCommand[] => [
  { kind: WmCommandKind.BeginResize, id: 'wl', edge: ResizeEdge.BottomRight },
  { kind: WmCommandKind.PointerDelta, dx, dy },
  { kind: WmCommandKind.EndInteraction },
]

interface Asked {
  readonly width: number
  readonly height: number
  readonly serial: ConfigureSerial
}

/** A window `wl` whose client takes every size it is configured to, once `answer()` runs. */
function withClient(layout: LayoutModeValue, extra: Partial<AddWindowCommand> = {}) {
  const h = createEngine({ layout })
  /** Every configure the client was sent, oldest first. */
  const inbox: Asked[] = []
  h.onEffect = (effect) => {
    const call = h.log.configures.at(-1)
    if (effect !== 'configure' || call?.id !== 'wl') return
    inbox.push({ width: call.width, height: call.height, serial: h.serials.get('wl')! })
  }
  const asked = () => inbox.at(-1)!
  const answerTo = ({ width, height, serial: answers }: Asked) =>
    h.engine.run([{ kind: WmCommandKind.CommitSize, id: 'wl', width, height, answers }])
  const answer = () => answerTo(asked())
  /** The client answers the last configure, with a size of its own. */
  const pick = (width: number, height: number) => commitSize(h, 'wl', width, height)
  /** Runs commands, then lets the client answer. */
  const settle = (...commands: readonly WmCommand[]) => {
    h.engine.run(commands)
    answer()
  }
  settle(addWayland('wl', SIZE, extra))
  return { h, inbox, asked, answer, answerTo, pick, settle, rect: () => rectOf(h, 'wl')! }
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
      c.answerTo(late)
      // Losing focus sends another configure, still with the window's own size.
      c.h.engine.run([addTerminal('front')])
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

  test('has the size its client picks right after a trip the client never saw', () => {
    const c = withClient(LayoutMode.Floating)
    const { x, y } = c.rect()
    c.h.engine.run([setLayout(LayoutMode.Tiling)])
    c.h.engine.run([setLayout(LayoutMode.Floating)])
    c.answer()
    c.pick(400, 300)
    c.settle(setLayout(LayoutMode.Tiling))
    c.settle(setLayout(LayoutMode.Floating))
    expect(c.rect()).toEqual({ x, y, width: 400, height: 300 + LayoutConst.TitleBarHeightPx })
  })

  test('has the size its client rounds the asked one to', () => {
    const c = withClient(LayoutMode.Floating)
    /** Commits the asked size rounded down to whole character cells. */
    const round = () => c.pick(c.asked().width - (c.asked().width % 7), c.asked().height - 2)
    c.h.engine.run([setLayout(LayoutMode.Tiling)])
    round()
    c.h.engine.run([setLayout(LayoutMode.Floating)])
    round()
    expect(c.rect()).toMatchObject({ width: 315, height: FRAME.height - 2 })
    const configures = c.inbox.length
    c.pick(476, 350)
    expect(c.rect()).toMatchObject({ width: 476, height: 350 + LayoutConst.TitleBarHeightPx })
    expect(c.inbox).toHaveLength(configures)
  })

  test('ignores sizes its client picked inside a tile', () => {
    const c = withClient(LayoutMode.Floating)
    const own = c.rect()
    c.settle(setLayout(LayoutMode.Tiling))
    c.pick(800, 600)
    c.settle(setLayout(LayoutMode.Floating))
    expect(c.rect()).toEqual(own)
  })

  test('keeps the size its client last picked while floating', () => {
    const c = withClient(LayoutMode.Floating)
    const { x, y } = c.rect()
    const grown = { x, y, width: 500, height: 300 + LayoutConst.TitleBarHeightPx }
    for (const layout of [LayoutMode.Tiling, LayoutMode.Scrolling]) {
      c.pick(500, 300)
      expect(c.rect()).toEqual(grown)
      c.settle(setLayout(layout))
      c.settle(setLayout(LayoutMode.Floating))
      expect(c.rect()).toEqual(grown)
      // After the trip its client is free to pick again.
      c.pick(SIZE.width, SIZE.height)
      expect(c.rect()).toEqual({ x, y, ...FRAME })
    }
  })

  test('keeps the size and place the user gave it', () => {
    const c = withClient(LayoutMode.Floating)
    const start = c.rect()
    c.settle(...resizeBy(90, 40))
    c.settle(moveBy(c.h, 'wl', -70, 25))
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
    c.settle(moveBy(c.h, 'wl', -70, 25))
    const { x, y } = c.rect()
    c.pick(500, 300)
    c.settle(setLayout(LayoutMode.Tiling))
    c.settle(setLayout(LayoutMode.Floating))
    expect(c.rect()).toEqual({ x, y, width: 500, height: 300 + LayoutConst.TitleBarHeightPx })
  })

  test('respects size limits its client set while tiled', () => {
    const limits: WmCommand = {
      kind: WmCommandKind.UpdateWindow,
      id: 'wl',
      contentConstraints: { minWidth: 360, maxHeight: 250 - LayoutConst.TitleBarHeightPx },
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
    for (const layout of [LayoutMode.Floating, LayoutMode.Tiling]) {
      const c = withClient(LayoutMode.Floating)
      c.settle(...resizeBy(90, 40))
      const { width, height } = c.rect()
      c.settle(
        setLayout(layout),
        { kind: WmCommandKind.AttachOutput, id: 'popout', viewport: DEFAULT_VIEWPORT },
        { kind: WmCommandKind.MoveToOutput, windowId: 'wl', output: 'popout' },
      )
      expect(c.rect()).toMatchObject({ width, height })
      expect(c.asked()).toMatchObject({ width, height: height - LayoutConst.TitleBarHeightPx })
      // The client is still free to pick a size there.
      c.pick(500, 300)
      expect(c.rect()).toMatchObject({ width: 500, height: 300 + LayoutConst.TitleBarHeightPx })
    }
  })

  test('a snapshot taken while tiled restores the floating size, not the tile', () => {
    const restoreKey = 'wl:foot:0'
    const a = withClient(LayoutMode.Floating, { restoreKey })
    a.settle(moveBy(a.h, 'wl', -70, 25))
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

describe('A client that sizes its floating window itself', () => {
  test('is not sent its own sizes back, however quickly it changes them', () => {
    const c = withClient(LayoutMode.Floating)
    const configures = c.inbox.length
    c.pick(400, 300)
    c.pick(500, 350)
    expect(c.inbox).toHaveLength(configures)
    expect(c.rect()).toMatchObject({ width: 500, height: 350 + LayoutConst.TitleBarHeightPx })
    // The next configure, here for lost focus, repeats the size it has.
    c.h.engine.run([addTerminal('front')])
    expect(c.inbox).toHaveLength(configures + 1)
    expect(c.asked()).toMatchObject({ width: 500, height: 350 })
  })

  test('settles when it changes size while a configure is on its way', () => {
    const c = withClient(LayoutMode.Floating)
    const seen = c.asked()
    c.h.engine.run([addTerminal('front')])
    const configures = c.inbox.length
    c.answerTo({ ...seen, width: 400, height: 300 })
    c.answerTo({ ...seen, width: 500, height: 350 })
    c.answer()
    expect(c.rect()).toMatchObject(FRAME)
    expect(c.inbox).toHaveLength(configures)
  })

  test('is asked to fit its limits once', () => {
    const c = withClient(LayoutMode.Floating)
    c.pick(64, 64)
    const asked = { width: 160, height: 120 - LayoutConst.TitleBarHeightPx }
    expect(c.asked()).toMatchObject(asked)
    const configures = c.inbox.length
    c.pick(64, 64)
    c.pick(48, 48)
    expect(c.inbox).toHaveLength(configures)
    expect(c.rect()).toMatchObject({ width: 160, height: 120 })
  })

  test('is asked for the size again when its limits bring back the last asked one', () => {
    const c = withClient(LayoutMode.Floating)
    c.pick(400, 300)
    c.settle({ kind: WmCommandKind.UpdateWindow, id: 'wl', contentConstraints: { maxWidth: 320 } })
    expect(c.asked()).toMatchObject({ width: 320, height: 300 })
    expect(c.rect()).toMatchObject({ width: 320, height: 300 + LayoutConst.TitleBarHeightPx })
  })
})

describe('A resize by the user', () => {
  /** Takes `edge` of a 400 × 300 app, which answers every configure, and moves it 10 px each way. */
  const dragged = (edge: ResizeEdgeValue) => {
    const c = withClient(LayoutMode.Floating)
    c.pick(400, 300)
    const start = c.rect()
    const by = (dx: number, dy: number) => c.settle({ kind: WmCommandKind.PointerDelta, dx, dy })
    const limit = (contentConstraints: Partial<WindowConstraints>) =>
      c.settle({ kind: WmCommandKind.UpdateWindow, id: 'wl', contentConstraints })
    c.settle({ kind: WmCommandKind.BeginResize, id: 'wl', edge })
    by(10, 10)
    return { ...c, start, by, limit }
  }

  test('leaves the size along the axis that no edge moves on to the app', () => {
    const { Left, Right, Top, Bottom } = ResizeEdge
    for (const edge of [Left, Right]) {
      const c = dragged(edge)
      // The app is taller for a moment, and then takes any height again.
      c.limit({ minHeight: 500 - LayoutConst.TitleBarHeightPx })
      c.limit({ minHeight: 0 })
      const own = c.rect()
      const configures = c.inbox.length
      c.by(0, 1)
      expect(c.rect()).toEqual(own)
      expect(c.inbox).toHaveLength(configures)
      c.by(5, 0)
      expect(c.rect().height).toBe(own.height)
    }
    for (const edge of [Top, Bottom]) {
      const c = dragged(edge)
      c.limit({ minWidth: 600 })
      c.limit({ minWidth: 0 })
      const own = c.rect()
      c.by(1, 0)
      expect(c.rect()).toEqual(own)
      c.by(0, 5)
      expect(c.rect().width).toBe(own.width)
    }
  })

  test('keeps the size the app chooses on the other axis without changing its limits', () => {
    const { Left, Right, Top, Bottom, BottomRight } = ResizeEdge
    for (const edge of [Left, Right]) {
      const c = dragged(edge)
      const { width } = c.asked()
      const configures = c.inbox.length
      c.pick(width, 400)
      expect(c.rect().height).toBe(400 + LayoutConst.TitleBarHeightPx)
      expect(c.inbox).toHaveLength(configures)
      c.by(1, 0)
      expect(c.asked()).toMatchObject({ width: width + (edge === Left ? -1 : 1), height: 400 })
    }
    for (const edge of [Top, Bottom]) {
      const c = dragged(edge)
      const { height } = c.asked()
      c.pick(500, height)
      c.by(0, 1)
      expect(c.asked()).toMatchObject({ width: 500, height: height + (edge === Top ? -1 : 1) })
    }
    const c = dragged(BottomRight)
    c.pick(500, 400)
    c.by(1, 1)
    expect(c.asked()).toMatchObject({ width: 411, height: 311 })
  })

  test('asks only once for the dragged width when the app rounds both dimensions to cells', () => {
    const c = dragged(ResizeEdge.Right)
    const configures = c.inbox.length
    const cells = () => c.pick(408, 288)
    cells()
    expect(c.asked()).toMatchObject({ width: 410, height: 288 })
    cells()
    cells()
    expect(c.inbox).toHaveLength(configures + 1)
    c.h.engine.run([{ kind: WmCommandKind.EndInteraction }])
    cells()
    expect(c.rect()).toMatchObject({ width: 408, height: 288 + LayoutConst.TitleBarHeightPx })
  })

  test('holds the side across from each edge when the app raises its smallest size', () => {
    const { None, ...edges } = ResizeEdge
    for (const edge of Object.values(edges)) {
      const left = (edge & ResizeEdge.Left) !== None
      const top = (edge & ResizeEdge.Top) !== None
      const across = ({ x, y, width, height }: WindowRect) => ({
        x: left ? x + width : x,
        y: top ? y + height : y,
      })
      const c = dragged(edge)
      const { start } = c
      c.limit({ minWidth: 600, minHeight: 500 - LayoutConst.TitleBarHeightPx })
      c.by(1, 1)
      expect(across(c.rect())).toEqual(across(start))
      expect(c.rect()).toMatchObject({ width: 600, height: 500 })

      // An edge goes back to the pointer once it may. The app keeps its size along the other axis.
      c.limit({ minWidth: 0, minHeight: 0 })
      c.by(1, 1)
      const wide = left || (edge & ResizeEdge.Right) !== None
      const tall = top || (edge & ResizeEdge.Bottom) !== None
      const widthChange = left ? -12 : 12
      const heightChange = top ? -12 : 12
      expect(across(c.rect())).toEqual(across(start))
      expect(c.rect()).toMatchObject({
        width: wide ? start.width + widthChange : 600,
        height: tall ? start.height + heightChange : 500,
      })
    }
  })

  test('starts from the size the client picked, also after a trip it never saw', () => {
    for (const trip of [[], [setLayout(LayoutMode.Tiling), setLayout(LayoutMode.Floating)]]) {
      const c = withClient(LayoutMode.Floating)
      for (const command of trip) c.h.engine.run([command])
      c.answer()
      c.pick(400, 300)
      c.h.engine.run(resizeBy(10, 10))
      expect(c.asked()).toMatchObject({ width: 410, height: 310 })
      c.answer()
      expect(c.rect()).toMatchObject({ width: 410, height: 310 + LayoutConst.TitleBarHeightPx })
    }
  })

  test('keeps growing a client that rounds its size down', () => {
    const c = withClient(LayoutMode.Floating)
    c.h.engine.run([{ kind: WmCommandKind.BeginResize, id: 'wl', edge: ResizeEdge.BottomRight }])
    for (let i = 0; i < 20; i++) {
      c.h.engine.run([{ kind: WmCommandKind.PointerDelta, dx: 1, dy: 0 }])
      c.pick(c.asked().width - (c.asked().width % 8), SIZE.height)
    }
    c.h.engine.run([{ kind: WmCommandKind.EndInteraction }])
    expect(c.asked()).toMatchObject({ width: 340 })
    const configures = c.inbox.length
    c.pick(336, SIZE.height)
    expect(c.rect()).toMatchObject({ width: 336 })
    expect(c.inbox).toHaveLength(configures)
  })

  test('keeps the far edge still while the client works through the sizes it was asked for', () => {
    const c = withClient(LayoutMode.Floating)
    const start = c.rect()
    c.h.engine.run([
      { kind: WmCommandKind.BeginResize, id: 'wl', edge: ResizeEdge.Left },
      { kind: WmCommandKind.PointerDelta, dx: -40, dy: 0 },
    ])
    const behind = c.asked()
    c.h.engine.run([{ kind: WmCommandKind.PointerDelta, dx: -40, dy: 0 }])
    c.h.engine.run([{ kind: WmCommandKind.EndInteraction }])
    c.answerTo(behind)
    expect(c.rect()).toMatchObject({ x: start.x - 40, width: start.width + 40 })
    c.answer()
    expect(c.rect()).toMatchObject({ x: start.x - 80, width: start.width + 80 })
  })
})

describe('A resize past the reach of the title bar', () => {
  const work = { width: DEFAULT_VIEWPORT.width, height: DEFAULT_VIEWPORT.height }
  const far = 5000
  /** Where the window starts, the edge dragged and how far; then the edges that must hold. */
  const drags = [
    { name: 'top, up', from: [0, 0], edge: ResizeEdge.Top, by: [0, -far], holds: ['bottom'] },
    { name: 'top, down', from: [0, far], edge: ResizeEdge.Top, by: [0, far], holds: ['bottom'] },
    { name: 'left, out', from: [0, 0], edge: ResizeEdge.Left, by: [-far, 0], holds: ['right'] },
    { name: 'left, in', from: [far, 0], edge: ResizeEdge.Left, by: [far, 0], holds: ['right'] },
    { name: 'right, in', from: [-far, 0], edge: ResizeEdge.Right, by: [-far, 0], holds: ['left'] },
    { name: 'bottom, up', from: [0, far], edge: ResizeEdge.Bottom, by: [0, -far], holds: ['top'] },
    {
      name: 'top left corner, out',
      from: [0, 0],
      edge: ResizeEdge.TopLeft,
      by: [-far, -far],
      holds: ['bottom', 'right'],
    },
    {
      name: 'top left corner, in',
      from: [far, far],
      edge: ResizeEdge.TopLeft,
      by: [far, far],
      holds: ['bottom', 'right'],
    },
  ] as const

  const edges = (rect: { x: number; y: number; width: number; height: number }) => ({
    left: rect.x,
    top: rect.y,
    right: rect.x + rect.width,
    bottom: rect.y + rect.height,
  })

  /**
   * Drags the edge in small steps, against a client that draws each size it is asked for.
   * Returns where the window's edges were before the drag, at each step and after it.
   */
  function drag(add: ReturnType<typeof addTerminal>, { from, edge, by }: (typeof drags)[number]) {
    const h = createEngine()
    const run = (commands: readonly WmCommand[]) => {
      h.engine.run(commands)
      const asked = h.log.configures.at(-1)
      if (asked) commitSize(h, 'wl', asked.width, asked.height)
      return edges(rectOf(h, 'wl')!)
    }
    h.engine.run([add])
    run(resizeBy(200, 200))
    const before = run([moveBy(h, 'wl', from[0], from[1])])
    h.engine.run([{ kind: WmCommandKind.BeginResize, id: 'wl', edge }])
    const step = { kind: WmCommandKind.PointerDelta, dx: by[0] * 0.02, dy: by[1] * 0.02 } as const
    const during = Array.from({ length: 20 }, () => run([step]))
    return { before, during, after: run([{ kind: WmCommandKind.EndInteraction }]) }
  }

  const cases = [addWayland('wl', SIZE), addTerminal('wl')].flatMap((add) =>
    drags.map((dragged) => ({ add, dragged })),
  )
  for (const { add, dragged } of cases) {
    test(`keeps the far edge of a ${add.windowKind} window still: ${dragged.name}`, () => {
      const { before, during, after } = drag(add, dragged)
      for (const side of dragged.holds) {
        expect(new Set(during.map((at) => at[side]))).toEqual(new Set([before[side]]))
        expect(after[side]).toBe(before[side])
      }
      // The title bar is still within the user's reach.
      expect(after.top).toBeGreaterThanOrEqual(0)
      expect(after.top).toBeLessThanOrEqual(work.height - LayoutConst.TitleBarHeightPx)
      expect(after.left).toBeLessThanOrEqual(work.width - LayoutConst.MinVisibleTitlePx)
      expect(after.right).toBeGreaterThanOrEqual(LayoutConst.MinVisibleTitlePx)
    })
  }
})

describe('A floating window near or past the edge of its work area', () => {
  const small: ViewportMetrics = { ...DEFAULT_VIEWPORT, width: 500, height: 300 }
  const edge = {
    x: small.width - LayoutConst.MinVisibleTitlePx,
    y: small.height - LayoutConst.TitleBarHeightPx,
  }

  test('keeps its title bar within reach and puts it back when the area grows', () => {
    for (const add of [addWayland('wl', SIZE), addTerminal('wl')]) {
      const h = createEngine()
      h.engine.run([add])
      h.engine.run([moveBy(h, 'wl', 5000, 5000)])
      const placed = rectOf(h, 'wl')!
      h.engine.run([setViewport(small)])
      expect(rectOf(h, 'wl')).toEqual({ ...placed, ...edge })
      h.engine.run([setViewport(DEFAULT_VIEWPORT)])
      expect(rectOf(h, 'wl')).toEqual(placed)
    }
  })

  test('reaches a window that comes back from Tiling', () => {
    const c = withClient(LayoutMode.Floating)
    c.settle(moveBy(c.h, 'wl', 5000, 5000))
    c.settle(setLayout(LayoutMode.Tiling))
    c.settle(setViewport(small))
    c.settle(setLayout(LayoutMode.Floating))
    expect(c.rect()).toEqual({ ...edge, ...FRAME })
  })

  test('a move starts from where the window is drawn', () => {
    const c = withClient(LayoutMode.Floating)
    c.settle(moveBy(c.h, 'wl', 5000, 5000))
    c.h.engine.run([setViewport(small)])
    c.h.engine.run([moveBy(c.h, 'wl', -30, -20)])
    expect(c.rect()).toEqual({ x: edge.x - 30, y: edge.y - 20, ...FRAME })
  })

  test('a move starts from where a narrower frame is drawn past the left edge', () => {
    const c = withClient(LayoutMode.Floating)
    c.h.engine.run(resizeBy(200, 0))
    c.h.engine.run([moveBy(c.h, 'wl', -5000, 0)])
    // The client has yet to answer the wider size, so its frame still has the old one.
    const x = LayoutConst.MinVisibleTitlePx - FRAME.width
    expect(c.rect()).toMatchObject({ x, width: FRAME.width })
    c.h.engine.run([moveBy(c.h, 'wl', 30, 0)])
    expect(c.rect()).toMatchObject({ x: x + 30, width: FRAME.width })
  })

  test('a window moved before its client leaves the tile size still gets its own', () => {
    const c = withClient(LayoutMode.Floating)
    const { x, y } = c.rect()
    c.settle(setLayout(LayoutMode.Tiling))
    c.h.engine.run([setLayout(LayoutMode.Floating)])
    c.h.engine.run([moveBy(c.h, 'wl', -30, 20)])
    c.answer()
    expect(c.rect()).toEqual({ x: x - 30, y: y + 20, ...FRAME })
  })

  test('a resize starts from the size that is drawn', () => {
    const c = withClient(LayoutMode.Floating)
    c.settle(setLayout(LayoutMode.Tiling))
    c.h.engine.run([setLayout(LayoutMode.Floating)])
    const drawn = c.rect()
    c.settle(...resizeBy(-20, -10))
    expect(c.rect()).toEqual({ ...drawn, width: drawn.width - 20, height: drawn.height - 10 })
  })
})
