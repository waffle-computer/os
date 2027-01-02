import { describe, expect, test } from 'bun:test'
import {
  LayerKind,
  LayoutConst,
  LayoutMode,
  MAIN_OUTPUT,
  WindowStateFlag,
  WindowStateKey,
  WmCommandKind,
  type WmCommand,
} from '../../../src/wm'
import {
  addTerminal,
  addWayland,
  clearLog,
  createEngine,
  MOBILE_VIEWPORT,
  type EngineHarness,
} from './harness'

const SIZE = { width: 400, height: 300 }
const WORK = { x: 0, y: 0, width: 1280, height: 720 }

describe('Desktop windows', () => {
  const zOf = (h: EngineHarness, id: string) => h.engine.frame.get().windows.get(id)!.zIndex

  test('every window raises when it takes focus, terminals included', () => {
    const h = createEngine()
    const ids = ['terminal-1', 'terminal-2', 'wl-1']
    h.engine.run([addTerminal('terminal-1'), addTerminal('terminal-2'), addWayland('wl-1', SIZE)])
    for (const id of ['terminal-1', 'wl-1', 'terminal-2', 'terminal-1']) {
      h.engine.run([{ kind: WmCommandKind.Focus, id }])
      for (const other of ids.filter((candidate) => candidate !== id)) {
        expect(zOf(h, id)).toBeGreaterThan(zOf(h, other))
      }
    }
  })

  test('the first window opens centered with chrome; the next cascade from the topmost', () => {
    const h = createEngine()
    h.engine.run([addTerminal('terminal-1')])
    const first = h.engine.frame.get().windows.get('terminal-1')!
    expect(first.borderless).toBe(false)
    expect(first.rect).toEqual({ x: 192, y: 108, width: 896, height: 504 })
    h.engine.run([addTerminal('terminal-2')])
    h.engine.run([addTerminal('terminal-3')])
    const rectOf = (id: string) => h.engine.frame.get().windows.get(id)!.rect
    const step = LayoutConst.CascadeStepPx
    const size = {
      width: LayoutConst.DefaultFloatWidthPx,
      height: LayoutConst.DefaultFloatHeightPx,
    }
    expect(rectOf('terminal-2')).toEqual({ x: 192 + step, y: 108 + step, ...size })
    expect(rectOf('terminal-3')).toEqual({ x: 192 + 2 * step, y: 108 + 2 * step, ...size })
  })

  test('a lone terminal can be set full screen and back like any window', () => {
    const h = createEngine()
    h.engine.run([addTerminal('terminal-1')])
    const rectOf = () => h.engine.frame.get().windows.get('terminal-1')!.rect
    const placed = rectOf()
    const fullscreen: WmCommand = {
      kind: WmCommandKind.ToggleState,
      id: 'terminal-1',
      state: WindowStateKey.Fullscreen,
    }
    h.engine.run([fullscreen])
    const view = h.engine.frame.get().windows.get('terminal-1')!
    expect(view.fullscreen).toBe(true)
    expect(view.borderless).toBe(true)
    expect(view.rect).toEqual(WORK)
    h.engine.run([fullscreen])
    expect(h.engine.frame.get().windows.get('terminal-1')!.fullscreen).toBe(false)
    expect(rectOf()).toEqual(placed)
  })
})

describe('maximize and full screen in every layout', () => {
  const DESKTOP_LAYOUTS = [LayoutMode.Floating, LayoutMode.Tiling, LayoutMode.Scrolling] as const
  const toggle = (id: string, state: (typeof WindowStateKey)[keyof typeof WindowStateKey]) =>
    ({ kind: WmCommandKind.ToggleState, id, state }) as const
  const setLayout = (layout: (typeof DESKTOP_LAYOUTS)[number]): WmCommand => ({
    kind: WmCommandKind.SetLayout,
    output: MAIN_OUTPUT,
    layout,
  })
  const viewOf = (h: EngineHarness, id: string) => h.engine.frame.get().windows.get(id)!

  /** The window's rect as the user sees it: Scrolling draws its strip scrolled by `scrollLeft`. */
  function onScreen(h: EngineHarness, id: string) {
    const rect = viewOf(h, id).rect
    const scrollLeft = h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.scrollLeft ?? 0
    return { ...rect, x: rect.x - scrollLeft }
  }

  function expectOnTop(h: EngineHarness, id: string): void {
    const frame = h.engine.frame.get()
    for (const other of frame.windows.values()) {
      if (other.id !== id) expect(viewOf(h, id).zIndex).toBeGreaterThan(other.zIndex)
    }
  }

  function threeWindows(): EngineHarness {
    const h = createEngine()
    h.engine.run([addTerminal('terminal-1'), addTerminal('terminal-2'), addWayland('wl-1', SIZE)])
    return h
  }

  for (const layout of DESKTOP_LAYOUTS) {
    test(`${layout}: full screen covers the output without decorations, on top`, () => {
      const h = threeWindows()
      h.engine.run([setLayout(layout), { kind: WmCommandKind.Focus, id: 'wl-1' }])
      clearLog(h.log)
      h.engine.run([toggle('wl-1', WindowStateKey.Fullscreen)])
      const view = viewOf(h, 'wl-1')
      expect(view.fullscreen).toBe(true)
      expect(view.maximized).toBe(false)
      expect(view.borderless).toBe(true)
      expect(onScreen(h, 'wl-1')).toEqual(WORK)
      expectOnTop(h, 'wl-1')
      // The client is configured to the whole output, and no longer as a tile.
      expect(h.log.configures.at(-1)).toMatchObject({
        id: 'wl-1',
        width: WORK.width,
        height: WORK.height,
        states: [WindowStateFlag.Activated, WindowStateFlag.Fullscreen],
      })
    })

    test(`${layout}: maximize fills the work area with its title bar, on top`, () => {
      const h = threeWindows()
      h.engine.run([setLayout(layout), { kind: WmCommandKind.Focus, id: 'terminal-1' }])
      h.engine.run([toggle('terminal-1', WindowStateKey.Maximized)])
      const view = viewOf(h, 'terminal-1')
      expect(view.maximized).toBe(true)
      expect(view.fullscreen).toBe(false)
      expect(view.borderless).toBe(false)
      expect(onScreen(h, 'terminal-1')).toEqual(WORK)
      expectOnTop(h, 'terminal-1')
      h.engine.run([toggle('terminal-1', WindowStateKey.Maximized)])
      expect(viewOf(h, 'terminal-1').maximized).toBe(false)
      expect(viewOf(h, 'terminal-1').rect).not.toEqual(WORK)
    })
  }

  test('switching layouts keeps a full screen window covering the output', () => {
    const h = threeWindows()
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'terminal-2' }])
    const tiled = (() => {
      h.engine.run([setLayout(LayoutMode.Tiling)])
      const rect = viewOf(h, 'terminal-2').rect
      h.engine.run([setLayout(LayoutMode.Floating)])
      return rect
    })()
    h.engine.run([toggle('terminal-2', WindowStateKey.Fullscreen)])
    for (const layout of [LayoutMode.Tiling, LayoutMode.Scrolling, LayoutMode.Floating]) {
      h.engine.run([setLayout(layout)])
      const view = viewOf(h, 'terminal-2')
      expect(view.fullscreen).toBe(true)
      expect(view.borderless).toBe(true)
      expect(onScreen(h, 'terminal-2')).toEqual(WORK)
      expectOnTop(h, 'terminal-2')
    }
    h.engine.run([setLayout(LayoutMode.Tiling), toggle('terminal-2', WindowStateKey.Fullscreen)])
    const view = viewOf(h, 'terminal-2')
    expect(view.fullscreen).toBe(false)
    expect(view.borderless).toBe(false)
    expect(view.rect).toEqual(tiled)
  })

  test('a focused tile stacks above a full screen window it does not own', () => {
    const h = threeWindows()
    h.engine.run([setLayout(LayoutMode.Tiling), { kind: WmCommandKind.Focus, id: 'terminal-1' }])
    h.engine.run([toggle('terminal-1', WindowStateKey.Fullscreen)])
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'terminal-2' }])
    expect(viewOf(h, 'terminal-1').fullscreen).toBe(true)
    expectOnTop(h, 'terminal-2')
  })

  /** A focus-holding layer, like the launcher. */
  const openPanel: WmCommand = {
    kind: WmCommandKind.OpenLayer,
    layer: {
      id: 'panel',
      kind: LayerKind.Launcher,
      parentId: null,
      connectionGen: null,
      holdsFocus: true,
      dismissOnEscape: true,
      dismissOnOutside: true,
    },
  }
  const closePanel: WmCommand = { kind: WmCommandKind.LayerEscape }

  /** What the user sees of each window: where it is on screen and how it stacks. */
  function stacking(h: EngineHarness) {
    const frame = h.engine.frame.get()
    return Array.from(frame.windows.values(), (view) => ({
      id: view.id,
      zIndex: view.zIndex,
      visible: view.visible,
      onScreen: onScreen(h, view.id),
    }))
  }

  for (const layout of [LayoutMode.Tiling, LayoutMode.Scrolling] as const) {
    test(`${layout}: a layer holding keyboard focus restacks and scrolls nothing`, () => {
      const h = threeWindows()
      h.engine.run([setLayout(layout), { kind: WmCommandKind.Focus, id: 'terminal-1' }])
      h.engine.run([toggle('terminal-1', WindowStateKey.Fullscreen)])
      for (const front of ['terminal-2', 'terminal-1']) {
        h.engine.run([{ kind: WmCommandKind.Focus, id: front }])
        expectOnTop(h, front)
        const before = stacking(h)
        h.engine.run([openPanel])
        expect(h.engine.focusedId).toBeNull()
        expect(stacking(h)).toEqual(before)
        h.engine.run([closePanel])
        expect(h.engine.focusedId).toBe(front)
        expect(stacking(h)).toEqual(before)
      }
    })
  }

  test('Floating raises the front window even while a layer holds keyboard focus', () => {
    const h = threeWindows()
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'terminal-1' }])
    h.engine.run([setLayout(LayoutMode.Tiling), { kind: WmCommandKind.Focus, id: 'terminal-2' }])
    h.engine.run([openPanel, setLayout(LayoutMode.Floating)])
    expect(h.engine.focusedId).toBeNull()
    expectOnTop(h, 'terminal-2')
    expect(h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.activeId).toBe('terminal-2')
  })

  test('on a phone, a layer holding keyboard focus keeps the front app', () => {
    const h = createEngine({ viewport: MOBILE_VIEWPORT })
    h.engine.run([addTerminal('terminal-1'), addTerminal('terminal-2')])
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'terminal-1' }])
    const before = stacking(h)
    expect(viewOf(h, 'terminal-1').visible).toBe(true)
    h.engine.run([openPanel])
    expect(h.engine.focusedId).toBeNull()
    expect(stacking(h)).toEqual(before)
    expect(h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.activeId).toBe('terminal-1')
  })

  test('on a phone, maximize and full screen change nothing and report nothing', () => {
    const h = createEngine({ viewport: MOBILE_VIEWPORT })
    h.engine.run([addTerminal('terminal-1'), addTerminal('terminal-2')])
    const output = () => h.engine.frame.get().outputs.get(MAIN_OUTPUT)!
    const app = output().appRect!
    expect(viewOf(h, 'terminal-2').rect).toEqual(app)
    for (const state of [WindowStateKey.Maximized, WindowStateKey.Fullscreen]) {
      h.engine.run([toggle('terminal-2', state)])
      const view = viewOf(h, 'terminal-2')
      expect(view.maximized).toBe(false)
      expect(view.fullscreen).toBe(false)
      expect(view.borderless).toBe(true)
      expect(view.rect).toEqual(app)
    }
    expect(output().appRect).toEqual(app)
  })
})
