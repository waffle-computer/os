import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  DismissReason,
  LayerKind,
  LayoutConst,
  LayoutMode,
  NO_CONFIGURE,
  MAIN_OUTPUT,
  Presentation,
  ResizeEdge,
  WindowStateFlag,
  WindowStateKey,
  WmCommandKind,
  WmReentryError,
  type ResizeEdgeValue,
  type WmCommand,
} from '../../../src/wm'
import {
  addTerminal,
  addWayland,
  clearLog,
  commitSize,
  createEngine,
  MOBILE_VIEWPORT,
  moveBy,
  placeAt,
  rectOf,
  type EngineHarness,
} from './harness'

const SIZE = { width: 400, height: 300 }
const TITLE = LayoutConst.TitleBarHeightPx

function withWayland(...ids: string[]): EngineHarness {
  const h = createEngine()
  h.engine.run(ids.map((id) => addWayland(id, SIZE)))
  clearLog(h.log)
  return h
}

describe('WmEngine single pass', () => {
  test('a run that changes nothing emits no effects and keeps the same frame object', () => {
    const h = withWayland('wl-1')
    h.engine.frame.flush()
    const frame = h.engine.frame.get()
    const noOps: WmCommand[][] = [
      [],
      [{ kind: WmCommandKind.UpdateWindow, id: 'wl-1' }],
      [{ kind: WmCommandKind.UpdateWindow, id: 'wl-1', title: '', appId: '' }],
      [{ kind: WmCommandKind.CommitSize, id: 'wl-1', ...SIZE, answers: NO_CONFIGURE }],
      [{ kind: WmCommandKind.Focus, id: 'missing' }],
      [{ kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Floating }],
      [{ kind: WmCommandKind.SetViewport, output: MAIN_OUTPUT, viewport: DEFAULT_VIEWPORT }],
      [{ kind: WmCommandKind.PointerDelta, dx: 5, dy: 5 }],
      [{ kind: WmCommandKind.EndInteraction }],
      [{ kind: WmCommandKind.LayerEscape }],
      [{ kind: WmCommandKind.LayerOutsidePress, insideLayerIds: [] }],
      [addWayland('wl-1', SIZE)],
    ]
    for (const commands of noOps) {
      h.engine.run(commands)
      expect(h.log.order).toEqual([])
      expect(h.engine.frame.get()).toBe(frame)
    }
    expect(h.clock.pending).toBe(0)
  })

  test('unchanged windows keep their WindowView objects when another window moves', () => {
    const h = withWayland('wl-1', 'wl-2')
    const before = h.engine.frame.get()
    h.engine.run([moveBy(h, 'wl-2', 10, 0)])
    const after = h.engine.frame.get()
    expect(after).not.toBe(before)
    expect(after.windows.get('wl-1')).toBe(before.windows.get('wl-1'))
    expect(after.windows.get('wl-2')).not.toBe(before.windows.get('wl-2'))
  })

  test('effects fire in a fixed order: configure, focus, close, layer', () => {
    const h = withWayland('wl-1')
    h.engine.run([
      {
        kind: WmCommandKind.OpenLayer,
        layer: {
          id: 'menu',
          kind: LayerKind.Launcher,
          parentId: null,
          connectionGen: null,
          holdsFocus: false,
          dismissOnEscape: true,
          dismissOnOutside: true,
        },
      },
    ])
    clearLog(h.log)
    h.engine.run([
      { kind: WmCommandKind.LayerEscape },
      { kind: WmCommandKind.Close, id: 'wl-1' },
      addWayland('wl-2', SIZE),
    ])
    expect(h.log.order).toEqual([
      'configure',
      'configure',
      'focusChanged',
      'closeRequested',
      'layerDismissed',
    ])
  })

  test('the frame is stored before effects run, so a focus effect can flush it', () => {
    const h = createEngine()
    h.onEffect = (name) => {
      if (name !== 'focusChanged') return
      expect(h.engine.frame.get().focusedId).toBe('wl-1')
      expect(h.engine.focusedId).toBe('wl-1')
    }
    h.engine.run([addWayland('wl-1', SIZE)])
    expect(h.log.focusChanged).toEqual(['wl-1'])
    expect(h.clock.pending).toBe(1)
    h.engine.frame.flush()
    expect(h.clock.pending).toBe(0)
  })
})

describe('UpdateWindow', () => {
  test('repeating a patch is a no-op; each changed field produces a new window record', () => {
    const h = createEngine()
    h.engine.run([
      addWayland('wl-1', SIZE, {
        parentId: 'parent-1',
        title: 'demo',
        appId: 'org.waffle.demo',
        contentConstraints: { minWidth: 200, minHeight: 150, maxWidth: 800, maxHeight: 600 },
      }),
    ])
    h.engine.frame.flush()
    clearLog(h.log)
    const changes = [
      { parentId: null },
      { title: '' },
      { appId: 'org.waffle.next' },
      { contentConstraints: { minWidth: 240 } },
      { contentConstraints: { minHeight: 180 } },
      { contentConstraints: { maxWidth: 900 } },
      { contentConstraints: { maxHeight: 700 } },
    ]
    let current = h.engine.get('wl-1')
    for (const patch of changes) {
      h.engine.run([{ kind: WmCommandKind.UpdateWindow, id: 'wl-1', ...patch }])
      const updated = h.engine.get('wl-1')
      expect(updated).not.toBe(current)
      const frame = h.engine.frame.get()
      h.engine.run([{ kind: WmCommandKind.UpdateWindow, id: 'wl-1', ...patch }])
      expect(h.engine.get('wl-1')).toBe(updated)
      expect(h.engine.frame.get()).toBe(frame)
      current = updated
    }
    // Metadata never moves the window or touches its state.
    expect(h.log.configures).toEqual([])
    expect(h.log.order).toEqual([])
  })
})

describe('Configure solver', () => {
  test('configures Wayland windows once per distinct rounded size and state set', () => {
    const h = createEngine()
    h.engine.run([addWayland('wl-1', SIZE), addTerminal('terminal-2', { focus: false })])
    expect(h.log.configures).toEqual([
      { id: 'wl-1', width: 400, height: 300, states: [WindowStateFlag.Activated], force: false },
    ])
    clearLog(h.log)

    // A viewport nudge that leaves the window's size alone sends nothing.
    h.engine.run([
      {
        kind: WmCommandKind.SetViewport,
        output: MAIN_OUTPUT,
        viewport: { ...DEFAULT_VIEWPORT, height: 719 },
      },
    ])
    expect(h.log.configures).toEqual([])

    // Focus moving away drops Activated.
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'terminal-2' }])
    expect(h.log.configures).toEqual([
      { id: 'wl-1', width: 400, height: 300, states: [], force: false },
    ])
  })

  test('rounds fractional geometry before diffing', () => {
    const h = createEngine({ layout: LayoutMode.Scrolling })
    h.engine.run([addWayland('wl-1', SIZE)])
    const first = h.log.configures.at(-1)!
    expect(Number.isInteger(first.width)).toBe(true)
    expect(Number.isInteger(first.height)).toBe(true)
    clearLog(h.log)
    h.engine.run([
      {
        kind: WmCommandKind.SetViewport,
        output: MAIN_OUTPUT,
        viewport: { ...DEFAULT_VIEWPORT, width: 1280.2 },
      },
    ])
    expect(h.log.configures).toEqual([])
  })

  test('a redundant unset_maximized gets exactly one forced configure', () => {
    const h = withWayland('wl-1')
    const unset: WmCommand = {
      kind: WmCommandKind.StateRequest,
      id: 'wl-1',
      state: WindowStateKey.Maximized,
      value: false,
    }
    h.engine.run([unset])
    expect(h.log.configures).toEqual([
      { id: 'wl-1', width: 400, height: 300, states: [WindowStateFlag.Activated], force: true },
    ])
    clearLog(h.log)
    h.engine.run([unset])
    expect(h.log.configures).toHaveLength(1)
    expect(h.log.configures[0]!.force).toBe(true)
    clearLog(h.log)
    // The reply is consumed: an unrelated solve does not force again.
    h.engine.run([{ kind: WmCommandKind.UpdateWindow, id: 'wl-1', title: 'x' }])
    expect(h.log.configures).toEqual([])
  })

  test('set_maximized and set_fullscreen apply and reply; minimize never forces a reply', () => {
    const h = withWayland('wl-1')
    h.engine.run([
      {
        kind: WmCommandKind.StateRequest,
        id: 'wl-1',
        state: WindowStateKey.Maximized,
        value: true,
      },
    ])
    expect(h.log.configures).toEqual([
      {
        id: 'wl-1',
        width: 1280,
        height: 720 - TITLE,
        states: [WindowStateFlag.Activated, WindowStateFlag.Maximized],
        force: true,
      },
    ])
    expect(rectOf(h, 'wl-1')).toEqual({ x: 0, y: 0, width: 1280, height: 720 })
    clearLog(h.log)
    h.engine.run([
      {
        kind: WmCommandKind.StateRequest,
        id: 'wl-1',
        state: WindowStateKey.Fullscreen,
        value: true,
      },
    ])
    expect(h.log.configures[0]).toMatchObject({ width: 1280, height: 720, force: true })
    expect(h.engine.frame.get().windows.get('wl-1')!.borderless).toBe(true)
    clearLog(h.log)
    h.engine.run([
      {
        kind: WmCommandKind.StateRequest,
        id: 'wl-1',
        state: WindowStateKey.Minimized,
        value: true,
      },
    ])
    // Losing focus removes activation, without forcing a reply or changing the size.
    expect(h.log.configures).toEqual([
      {
        id: 'wl-1',
        width: 1280,
        height: 720,
        states: [WindowStateFlag.Maximized, WindowStateFlag.Fullscreen],
        force: false,
      },
    ])
    expect(h.engine.get('wl-1')!.requested.minimized).toBe(true)
  })

  test('a repeated minimize request leaves the frame unchanged and sends no configure', () => {
    const h = withWayland('wl-1')
    const minimize = {
      kind: WmCommandKind.StateRequest,
      id: 'wl-1',
      state: WindowStateKey.Minimized,
      value: true,
    } as const
    h.engine.run([minimize])
    const frame = h.engine.frame.get()
    clearLog(h.log)
    h.engine.run([minimize])
    expect(h.engine.frame.get()).toBe(frame)
    expect(h.log.configures).toEqual([])
  })

  test('metadata updates never undo a user maximize (edge-triggered state)', () => {
    const h = withWayland('wl-1')
    h.engine.run([{ kind: WmCommandKind.ToggleState, id: 'wl-1', state: WindowStateKey.Maximized }])
    expect(h.log.configures.at(-1)).toMatchObject({ force: false, width: 1280 })
    h.engine.run([{ kind: WmCommandKind.UpdateWindow, id: 'wl-1', title: 'renamed' }])
    expect(h.engine.get('wl-1')!.requested.maximized).toBe(true)
    expect(rectOf(h, 'wl-1')).toEqual({ x: 0, y: 0, width: 1280, height: 720 })
  })

  test('a state request made before mapping is applied and answered at AddWindow', () => {
    const h = createEngine()
    h.engine.run([addWayland('wl-1', SIZE, { requested: { maximized: true }, stateReply: true })])
    expect(h.log.configures).toEqual([
      {
        id: 'wl-1',
        width: 1280,
        height: 720 - TITLE,
        states: [WindowStateFlag.Activated, WindowStateFlag.Maximized],
        force: true,
      },
    ])
  })

  test('terminals never receive configures', () => {
    const h = createEngine()
    h.engine.run([addTerminal('terminal-1'), addTerminal('terminal-2')])
    expect(h.log.configures).toEqual([])
  })
})

describe('Focus', () => {
  test('falls back by MRU, refreshes on re-focus, and walks open order with FocusAdjacent', () => {
    const h = createEngine()
    h.engine.run([addTerminal('a'), addTerminal('b'), addTerminal('c')])
    expect(h.engine.focusedId).toBe('c')
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'a' }])
    clearLog(h.log)

    h.engine.run([{ kind: WmCommandKind.Focus, id: 'a' }])
    expect(h.log.focusRefreshed).toEqual(['a'])
    expect(h.log.focusChanged).toEqual([])

    // MRU is a, c, b: closing a focuses c (most recent), not b (last inserted).
    h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'a' }])
    expect(h.engine.focusedId).toBe('c')
    h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'c' }])
    expect(h.engine.focusedId).toBe('b')
    h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'b' }])
    expect(h.engine.focusedId).toBeNull()
    expect(h.log.focusChanged).toEqual(['c', 'b', null])

    h.engine.run([addTerminal('x'), addTerminal('y'), addTerminal('z', { focus: false })])
    expect(h.engine.focusedId).toBe('y')
    h.engine.run([{ kind: WmCommandKind.FocusAdjacent, delta: 1 }])
    expect(h.engine.focusedId).toBe('z')
    h.engine.run([{ kind: WmCommandKind.FocusAdjacent, delta: 1 }])
    expect(h.engine.focusedId).toBe('x')
    h.engine.run([{ kind: WmCommandKind.FocusAdjacent, delta: -1 }])
    expect(h.engine.focusedId).toBe('z')
  })

  test('focus clears a minimized request', () => {
    const h = withWayland('wl-1', 'wl-2')
    h.engine.run([
      {
        kind: WmCommandKind.StateRequest,
        id: 'wl-1',
        state: WindowStateKey.Minimized,
        value: true,
      },
      { kind: WmCommandKind.Focus, id: 'wl-1' },
    ])
    expect(h.engine.get('wl-1')!.requested.minimized).toBe(false)
    expect(h.engine.focusedId).toBe('wl-1')
  })

  test('Close asks the owner and leaves the window until it is removed', () => {
    const h = withWayland('wl-1')
    h.engine.run([{ kind: WmCommandKind.Close, id: 'wl-1' }])
    expect(h.log.closes).toEqual(['wl-1'])
    expect(h.engine.get('wl-1')).toBeDefined()
  })
})

function resizedTerminal(edge: ResizeEdgeValue, steps: number) {
  const h = createEngine()
  h.engine.run([addTerminal('t1'), { kind: WmCommandKind.BeginResize, id: 't1', edge }])
  const step = { kind: WmCommandKind.PointerDelta, dx: 60 / steps, dy: -45 / steps }
  for (let i = 0; i < steps; i++) h.engine.run([step])
  return rectOf(h, 't1')!
}

describe('Floating interactions', () => {
  test('a resize only starts on a floating desktop output', () => {
    for (const layout of [LayoutMode.Scrolling, LayoutMode.Tiling]) {
      const h = createEngine({ layout })
      h.engine.run([
        addWayland('wl-1', SIZE),
        { kind: WmCommandKind.BeginResize, id: 'wl-1', edge: ResizeEdge.Right },
      ])
      expect(h.engine.interacting).toBe(false)
    }
    const mobile = createEngine({ viewport: MOBILE_VIEWPORT })
    mobile.engine.run([
      addWayland('wl-1', SIZE),
      addWayland('wl-2', SIZE),
      { kind: WmCommandKind.BeginResize, id: 'wl-1', edge: ResizeEdge.Right },
    ])
    expect(mobile.engine.interacting).toBe(false)
    expect(mobile.engine.frame.get().outputs.get(MAIN_OUTPUT)!.presentation).toBe(
      Presentation.Single,
    )
  })

  test('a window goes no further than its title bar stays reachable', () => {
    const h = withWayland('wl-1')
    h.engine.run([placeAt('wl-1', -5000, -5000)])
    expect(rectOf(h, 'wl-1')).toMatchObject({ x: LayoutConst.MinVisibleTitlePx - 400, y: 0 })
    h.engine.run([placeAt('wl-1', 9000, 9000)])
    expect(rectOf(h, 'wl-1')).toMatchObject({
      x: 1280 - LayoutConst.MinVisibleTitlePx,
      y: 720 - TITLE,
    })
  })

  test('terminals take the requested rect at once on a left-edge resize', () => {
    const h = createEngine()
    h.engine.run([addTerminal('t1'), addTerminal('t2')])
    const start = rectOf(h, 't2')!
    h.engine.run([
      { kind: WmCommandKind.BeginResize, id: 't2', edge: ResizeEdge.Left },
      { kind: WmCommandKind.PointerDelta, dx: -40, dy: 0 },
    ])
    expect(rectOf(h, 't2')).toEqual({ ...start, x: start.x - 40, width: start.width + 40 })
  })

  test('many small steps of a resize end where one long one does', () => {
    const { Left, Right, Top, Bottom, TopLeft, BottomRight } = ResizeEdge
    for (const edge of [Left, Right, Top, Bottom, TopLeft, BottomRight]) {
      const single = resizedTerminal(edge, 1)
      // Pointers report fractions of a pixel. These steps are over half of one, and under it.
      expect(resizedTerminal(edge, 110)).toEqual(single)
      expect(resizedTerminal(edge, 400)).toEqual(single)
    }
  })

  test('an edge that a limit stopped waits for the pointer to come back to it', () => {
    const h = createEngine()
    h.engine.run([addTerminal('t1')])
    const start = rectOf(h, 't1')!
    const by = (dx: number, dy: number) => ({ kind: WmCommandKind.PointerDelta, dx, dy })
    h.engine.run([
      { kind: WmCommandKind.BeginResize, id: 't1', edge: ResizeEdge.BottomRight },
      by(-5000, -5000),
    ])
    const smallest = rectOf(h, 't1')!
    expect(smallest.width).toBeLessThan(start.width)
    h.engine.run([by(300, 300)])
    expect(rectOf(h, 't1')).toEqual(smallest)
    h.engine.run([by(4680, 4690)])
    expect(rectOf(h, 't1')).toEqual({
      ...start,
      width: start.width - 20,
      height: start.height - 10,
    })
  })

  test('Wayland frames render the committed size against the anchored right edge', () => {
    const h = withWayland('wl-1')
    const start = rectOf(h, 'wl-1')!
    const right = start.x + start.width
    h.engine.run([
      { kind: WmCommandKind.BeginResize, id: 'wl-1', edge: ResizeEdge.Left },
      { kind: WmCommandKind.PointerDelta, dx: -50, dy: 0 },
    ])
    // The client has not committed yet: same size, same place.
    expect(rectOf(h, 'wl-1')).toEqual(start)
    expect(h.log.configures.at(-1)).toMatchObject({ width: 450 })

    // Each changed commit is positioned against the anchored right edge.
    commitSize(h, 'wl-1', 430, 300)
    expect(rectOf(h, 'wl-1')).toEqual({ x: right - 430, y: start.y, width: 430, height: 332 })

    // After the gesture ends, the commit that answers it settles the window and drops the anchor.
    h.engine.run([{ kind: WmCommandKind.EndInteraction }])
    commitSize(h, 'wl-1', 450, 300)
    expect(rectOf(h, 'wl-1')).toEqual({ x: right - 450, y: start.y, width: 450, height: 332 })

    // Later commits (client-driven resizes) grow rightwards from the settled position.
    commitSize(h, 'wl-1', 500, 300)
    expect(rectOf(h, 'wl-1')).toEqual({ x: right - 450, y: start.y, width: 500, height: 332 })
  })

  test('a client that refuses a size leaves no armed anchor behind', () => {
    const h = withWayland('wl-1')
    const start = rectOf(h, 'wl-1')!
    h.engine.run([
      { kind: WmCommandKind.BeginResize, id: 'wl-1', edge: ResizeEdge.TopLeft },
      { kind: WmCommandKind.PointerDelta, dx: -50, dy: -20 },
      { kind: WmCommandKind.EndInteraction },
    ])
    expect(rectOf(h, 'wl-1')).toEqual(start)
    // The next geometry command clears the anchor; a later commit moves nothing.
    h.engine.run([moveBy(h, 'wl-1', 10, 0)])
    commitSize(h, 'wl-1', 410, 300)
    expect(rectOf(h, 'wl-1')).toMatchObject({ x: start.x + 10, y: start.y, width: 410 })
  })
})

describe('Layers', () => {
  const layer = (id: string, extra: Record<string, unknown> = {}) => ({
    kind: WmCommandKind.OpenLayer,
    layer: {
      id,
      kind: LayerKind.Launcher,
      parentId: null,
      connectionGen: null,
      holdsFocus: false,
      dismissOnEscape: true,
      dismissOnOutside: true,
      ...extra,
    },
  })

  test('a holdsFocus layer takes focus from every window and gives it back on close', () => {
    const h = withWayland('wl-1')
    h.engine.run([layer('panel', { holdsFocus: true })])
    expect(h.engine.focusedId).toBeNull()
    expect(h.log.focusChanged).toEqual([null])
    expect(h.log.configures.at(-1)!.states).toEqual([])
    h.engine.run([{ kind: WmCommandKind.LayerEscape }])
    expect(h.engine.focusedId).toBe('wl-1')
    expect(h.log.focusChanged).toEqual([null, 'wl-1'])
  })

  test('Escape closes only the topmost Escape layer; outside presses respect children', () => {
    const h = withWayland('wl-1')
    h.engine.run([
      layer('confirm', { dismissOnOutside: false }),
      layer('popup'),
      layer('child', { parentId: 'popup' }),
    ])
    h.engine.run([{ kind: WmCommandKind.LayerOutsidePress, insideLayerIds: ['child'] }])
    expect(h.engine.layers.map((l) => l.id)).toEqual(['confirm', 'popup', 'child'])

    h.engine.run([{ kind: WmCommandKind.LayerEscape }])
    expect(h.engine.layers.map((l) => l.id)).toEqual(['confirm', 'popup'])
    expect(h.log.focusRefreshed).toEqual(['wl-1'])

    h.engine.run([{ kind: WmCommandKind.LayerOutsidePress, insideLayerIds: [] }])
    expect(h.engine.layers.map((l) => l.id)).toEqual(['confirm'])
    // The confirm layer ignores outside presses.
    h.engine.run([{ kind: WmCommandKind.LayerOutsidePress, insideLayerIds: [] }])
    expect(h.engine.layers.map((l) => l.id)).toEqual(['confirm'])
    expect(h.log.dismissed.map((d) => [d.layer.id, d.reason])).toEqual([
      ['child', DismissReason.Escape],
      ['popup', DismissReason.OutsidePress],
    ])
  })

  test('a window the user picks comes out from under what holds the keyboard', () => {
    const h = withWayland('wl-1')
    h.engine.run([
      layer('confirm', { dismissOnOutside: false }),
      layer('held', { holdsFocus: true, dismissOnOutside: false }),
      layer('launcher', { holdsFocus: true }),
    ])
    const open = () => h.engine.layers.map((l) => l.id)
    // One that opens by itself leaves them, and so does a pick from before they opened.
    h.engine.run([addWayland('wl-2', { width: 300, height: 200 }, { focus: true })])
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'wl-1', keepLayers: true }])
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'missing' }])
    expect(open()).toEqual(['confirm', 'held', 'launcher'])
    expect(h.engine.focusedId).toBeNull()

    h.engine.run([{ kind: WmCommandKind.Focus, id: 'wl-1' }])
    expect(open()).toEqual(['confirm', 'held'])
    expect(h.log.dismissed.map((d) => [d.layer.id, d.reason])).toEqual([
      ['launcher', DismissReason.OutsidePress],
    ])
    h.engine.run([{ kind: WmCommandKind.LayerEscape }])
    expect(h.engine.focusedId).toBe('wl-1')
  })

  test('closing a parent closes its children; the owner is not told about its own close', () => {
    const h = withWayland('wl-1')
    h.engine.run([layer('popup'), layer('child', { parentId: 'popup' })])
    h.engine.run([{ kind: WmCommandKind.DismissLayer, id: 'popup', reason: DismissReason.Owner }])
    expect(h.engine.layers).toEqual([])
    expect(h.log.dismissed.map((d) => [d.layer.id, d.reason])).toEqual([
      ['child', DismissReason.ParentClosed],
    ])
    // A layer whose parent is not open is refused.
    h.engine.run([layer('orphan', { parentId: 'missing' })])
    expect(h.engine.layers).toEqual([])
  })
})

describe('Re-entry', () => {
  test('commands issued by an effect run in one follow-up pass', () => {
    const h = createEngine()
    h.onEffect = (name) => {
      if (name === 'closeRequested') h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'b' }])
    }
    h.engine.run([addTerminal('a'), addTerminal('b')])
    h.engine.run([{ kind: WmCommandKind.Close, id: 'b' }])
    expect(h.engine.windowIds).toEqual(['a'])
    expect(h.engine.focusedId).toBe('a')
  })

  test('a second nested re-entry throws', () => {
    const h = createEngine()
    h.engine.run([addTerminal('a'), addTerminal('b')])
    h.onEffect = (name) => {
      if (name === 'focusChanged') h.engine.run([{ kind: WmCommandKind.FocusAdjacent, delta: 1 }])
    }
    expect(() => h.engine.run([{ kind: WmCommandKind.Focus, id: 'a' }])).toThrow(WmReentryError)
    h.onEffect = null
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'b' }])
    expect(h.engine.focusedId).toBe('b')
  })
})

describe('Outputs', () => {
  test('attach, move and detach keep windows and their floating size', () => {
    const h = withWayland('wl-1', 'wl-2')
    const size = rectOf(h, 'wl-1')!
    h.engine.run([
      {
        kind: WmCommandKind.AttachOutput,
        id: 'popout',
        viewport: { ...DEFAULT_VIEWPORT, width: 800, height: 600 },
      },
      { kind: WmCommandKind.MoveToOutput, windowId: 'wl-1', output: 'popout' },
    ])
    const frame = h.engine.frame.get()
    expect(frame.outputs.get('popout')!.windowIds).toEqual(['wl-1'])
    expect(frame.outputs.get(MAIN_OUTPUT)!.windowIds).toEqual(['wl-2'])
    expect(frame.windows.get('wl-1')).toMatchObject({ output: 'popout' })
    expect(rectOf(h, 'wl-1')).toMatchObject({ width: size.width, height: size.height })

    h.engine.run([{ kind: WmCommandKind.DetachOutput, id: 'popout' }])
    expect(h.engine.frame.get().outputs.has('popout')).toBe(false)
    // A window from another output goes last.
    expect(h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.windowIds).toEqual(['wl-2', 'wl-1'])
    // The main output can never be detached.
    h.engine.run([{ kind: WmCommandKind.DetachOutput, id: MAIN_OUTPUT }])
    expect(h.engine.frame.get().outputs.has(MAIN_OUTPUT)).toBe(true)
  })

  test('each output keeps its own layout', () => {
    const h = withWayland('wl-1')
    h.engine.run([
      { kind: WmCommandKind.AttachOutput, id: 'popout', viewport: DEFAULT_VIEWPORT },
      { kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Tiling },
    ])
    expect(h.engine.layoutOf(MAIN_OUTPUT)).toBe(LayoutMode.Tiling)
    expect(h.engine.layoutOf('popout')).toBe(LayoutMode.Floating)
  })

  test('a resize ends when its own output changes layout, not when another one does', () => {
    const h = withWayland('wl-1')
    const setLayout = (output: string): WmCommand => ({
      kind: WmCommandKind.SetLayout,
      output,
      layout: LayoutMode.Tiling,
    })
    h.engine.run([
      { kind: WmCommandKind.AttachOutput, id: 'popout', viewport: DEFAULT_VIEWPORT },
      { kind: WmCommandKind.BeginResize, id: 'wl-1', edge: ResizeEdge.Right },
      setLayout('popout'),
    ])
    expect(h.engine.interacting).toBe(true)
    h.engine.run([setLayout(MAIN_OUTPUT)])
    expect(h.engine.interacting).toBe(false)
  })

  test('a resize ends when its window closes or goes to another output', () => {
    const leave: readonly WmCommand[] = [
      { kind: WmCommandKind.RemoveWindow, id: 'wl-1' },
      { kind: WmCommandKind.MoveToOutput, windowId: 'wl-1', output: 'popout' },
    ]
    for (const command of leave) {
      const h = withWayland('wl-1', 'wl-2')
      h.engine.run([
        { kind: WmCommandKind.AttachOutput, id: 'popout', viewport: DEFAULT_VIEWPORT },
        { kind: WmCommandKind.BeginResize, id: 'wl-1', edge: ResizeEdge.Right },
        command,
      ])
      expect(h.engine.interacting).toBe(false)
      const other = rectOf(h, 'wl-2')
      h.engine.run([{ kind: WmCommandKind.PointerDelta, dx: 40, dy: 10 }])
      expect(rectOf(h, 'wl-2')).toEqual(other)
    }
  })
})

describe('Floating z-order', () => {
  const zOf = (h: EngineHarness, id: string) => h.engine.frame.get().windows.get(id)!.zIndex

  test('the focused window is on top after switching into Floating', () => {
    for (const layout of [LayoutMode.Tiling, LayoutMode.Scrolling]) {
      const h = createEngine({ layout })
      h.engine.run([
        addWayland('wl-1', SIZE),
        addWayland('wl-2', SIZE),
        { kind: WmCommandKind.Focus, id: 'wl-1' },
      ])
      h.engine.run([
        { kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Floating },
      ])
      expect(zOf(h, 'wl-1')).toBeGreaterThan(zOf(h, 'wl-2'))
    }
  })

  test('a window that opens unfocused stays below the focused one until it is focused', () => {
    const h = withWayland('wl-1')
    h.engine.run([addWayland('wl-2', SIZE, { focus: false })])
    expect(h.engine.focusedId).toBe('wl-1')
    expect(zOf(h, 'wl-1')).toBeGreaterThan(zOf(h, 'wl-2'))
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'wl-2' }])
    expect(zOf(h, 'wl-2')).toBeGreaterThan(zOf(h, 'wl-1'))
  })
})

describe('Interaction guards', () => {
  const maximize = (id: string): WmCommand => ({
    kind: WmCommandKind.ToggleState,
    id,
    state: WindowStateKey.Maximized,
  })

  test('maximized and fullscreen windows refuse to move and resize', () => {
    const h = withWayland('wl-1')
    const restored = rectOf(h, 'wl-1')
    const fullscreen: WmCommand = {
      kind: WmCommandKind.StateRequest,
      id: 'wl-1',
      state: WindowStateKey.Fullscreen,
      value: true,
    }
    for (const fill of [maximize('wl-1'), fullscreen]) {
      h.engine.run([fill])
      clearLog(h.log)
      h.engine.run([
        { kind: WmCommandKind.BeginResize, id: 'wl-1', edge: ResizeEdge.Left },
        { kind: WmCommandKind.PointerDelta, dx: -80, dy: 0 },
        { kind: WmCommandKind.EndInteraction },
        placeAt('wl-1', 300, 100),
      ])
      expect(h.engine.interacting).toBe(false)
      expect(h.log.configures).toEqual([])
    }
    // Back to normal, the window returns exactly where it was.
    h.engine.run([
      {
        kind: WmCommandKind.StateRequest,
        id: 'wl-1',
        state: WindowStateKey.Fullscreen,
        value: false,
      },
      maximize('wl-1'),
    ])
    expect(h.engine.get('wl-1')!.requested).toMatchObject({ maximized: false, fullscreen: false })
    expect(rectOf(h, 'wl-1')).toEqual(restored)
  })

  test('a resize with no edge is refused', () => {
    const h = withWayland('wl-1')
    h.engine.run([{ kind: WmCommandKind.BeginResize, id: 'wl-1', edge: ResizeEdge.None }])
    expect(h.engine.interacting).toBe(false)
    expect(h.log.configures).toEqual([])
  })

  test('maximizing mid-resize ends the interaction', () => {
    const h = withWayland('wl-1')
    h.engine.run([
      { kind: WmCommandKind.BeginResize, id: 'wl-1', edge: ResizeEdge.Right },
      { kind: WmCommandKind.PointerDelta, dx: 40, dy: 0 },
    ])
    expect(h.engine.interacting).toBe(true)
    clearLog(h.log)
    h.engine.run([
      {
        kind: WmCommandKind.StateRequest,
        id: 'wl-1',
        state: WindowStateKey.Maximized,
        value: true,
      },
    ])
    expect(h.engine.interacting).toBe(false)
    expect(h.log.configures.at(-1)!.states).toEqual([
      WindowStateFlag.Activated,
      WindowStateFlag.Maximized,
    ])
    clearLog(h.log)
    h.engine.run([{ kind: WmCommandKind.PointerDelta, dx: 40, dy: 0 }])
    expect(h.log.order).toEqual([])
  })
})
