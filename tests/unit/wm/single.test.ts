import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  DismissReason,
  FormFactor,
  LayoutConst,
  MAIN_OUTPUT,
  OVERVIEW_LAYER,
  Presentation,
  WindowStateFlag,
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
const OPEN_OVERVIEW: WmCommand = { kind: WmCommandKind.OpenLayer, layer: OVERVIEW_LAYER }
function phone(...windows: WmCommand[]): EngineHarness {
  const h = createEngine({ viewport: MOBILE_VIEWPORT })
  h.engine.run(windows)
  clearLog(h.log)
  return h
}

const output = (h: EngineHarness) => h.engine.frame.get().outputs.get(MAIN_OUTPUT)!
const view = (h: EngineHarness, id: string) => h.engine.frame.get().windows.get(id)!

function visibleIds(h: EngineHarness): string[] {
  const windows = Array.from(h.engine.frame.get().windows.values())
  return windows.filter((win) => win.visible).map((win) => win.id)
}

describe('Single-app presentation', () => {
  test('a phone draws the front window over the work area above the home handle', () => {
    const h = phone(addTerminal('t1'), addWayland('wl-1', SIZE))
    const out = output(h)
    expect(out.formFactor).toBe(FormFactor.Mobile)
    expect(out.presentation).toBe(Presentation.Single)
    const app = {
      x: 0,
      y: 0,
      width: MOBILE_VIEWPORT.width,
      height: MOBILE_VIEWPORT.height - LayoutConst.HomeHandlePx,
    }
    expect(out.appRect).toEqual(app)
    expect(out.recentIds).toEqual(['wl-1', 't1'])
    expect(visibleIds(h)).toEqual(['wl-1'])
    // Windows behind keep the app size, so terminal grids and canvases never collapse.
    expect(view(h, 't1').rect).toEqual(app)
    expect(view(h, 'wl-1').zIndex).toBeGreaterThan(view(h, 't1').zIndex)
    expect(view(h, 'wl-1').borderless).toBe(true)
  })

  test('a narrow window with a fine pointer and a wide phone both show desktop windows', () => {
    const narrow = createEngine({ viewport: { ...MOBILE_VIEWPORT, coarsePointer: false } })
    expect(output(narrow).presentation).toBe(Presentation.Windows)
    expect(output(narrow).formFactor).toBe(FormFactor.Desktop)
    const wide = createEngine({ viewport: { ...DEFAULT_VIEWPORT, coarsePointer: true } })
    expect(output(wide).presentation).toBe(Presentation.Windows)
    expect(output(wide).appRect).toBeNull()
  })

  test('a pointer that turns coarse on an unchanged size makes the output a phone', () => {
    const fine = { ...MOBILE_VIEWPORT, coarsePointer: false }
    const h = createEngine({ viewport: fine })
    h.engine.run([addTerminal('t1'), addTerminal('t2')])
    expect(output(h).presentation).toBe(Presentation.Windows)
    h.engine.run([
      { kind: WmCommandKind.SetViewport, output: MAIN_OUTPUT, viewport: MOBILE_VIEWPORT },
    ])
    expect(output(h).formFactor).toBe(FormFactor.Mobile)
    expect(output(h).presentation).toBe(Presentation.Single)
    expect(visibleIds(h)).toEqual(['t2'])
    h.engine.run([{ kind: WmCommandKind.SetViewport, output: MAIN_OUTPUT, viewport: fine }])
    expect(output(h).presentation).toBe(Presentation.Windows)
    expect(visibleIds(h).toSorted()).toEqual(['t1', 't2'])
  })

  test('hidden windows are configured at the app size and told they are maximized', () => {
    const h = createEngine({ viewport: MOBILE_VIEWPORT })
    h.engine.run([addWayland('wl-1', SIZE), addWayland('wl-2', SIZE)])
    const app = output(h).appRect!
    const sizes = new Map(h.log.configures.map((call) => [call.id, call]))
    for (const id of ['wl-1', 'wl-2']) {
      expect(sizes.get(id)).toMatchObject({ width: app.width, height: app.height })
      expect(sizes.get(id)!.states).toContain(WindowStateFlag.Maximized)
    }
    expect(sizes.get('wl-1')!.states).not.toContain(WindowStateFlag.Activated)
    expect(sizes.get('wl-2')!.states).toContain(WindowStateFlag.Activated)
  })

  test('a client mapped behind the front app waits for focus and closes back to it', () => {
    const h = phone(addWayland('front', SIZE))
    h.engine.run([addWayland('back', SIZE, { focus: false })])
    expect(visibleIds(h)).toEqual(['front'])
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'back' }])
    expect(visibleIds(h)).toEqual(['back'])
    h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'back' }])
    expect(visibleIds(h)).toEqual(['front'])
    h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'front' }])
    expect(visibleIds(h)).toEqual([])
    h.engine.run([addWayland('new', SIZE)])
    expect(visibleIds(h)).toEqual(['new'])
    expect(h.log.focusChanged).toEqual(['back', 'front', null, 'new'])
  })
})

describe('Overview', () => {
  test('draws every window and holds focus until it closes', () => {
    const h = phone(addTerminal('t1'), addWayland('wl-1', SIZE))
    h.engine.run([OPEN_OVERVIEW])
    expect(visibleIds(h).toSorted()).toEqual(['t1', 'wl-1'])
    expect(h.engine.focusedId).toBeNull()
    expect(h.log.focusChanged).toEqual([null])
    h.engine.run([
      { kind: WmCommandKind.Focus, id: 't1' },
      {
        kind: WmCommandKind.DismissLayer,
        id: OVERVIEW_LAYER.id,
        reason: DismissReason.Owner,
      },
    ])
    expect(h.engine.focusedId).toBe('t1')
    expect(visibleIds(h)).toEqual(['t1'])
    expect(h.log.dismissed).toEqual([])
  })

  test('an app that opens focused closes it; one that opens behind does not', () => {
    const h = phone(addTerminal('t1'))
    h.engine.run([OPEN_OVERVIEW, addTerminal('t2', { focus: false })])
    expect(h.engine.layers.map((layer) => layer.id)).toEqual([OVERVIEW_LAYER.id])
    h.engine.run([addTerminal('t3')])
    expect(h.engine.layers).toEqual([])
    expect(h.engine.focusedId).toBe('t3')
    expect(visibleIds(h)).toEqual(['t3'])
    expect(h.log.dismissed).toEqual([])
  })

  test('Escape closes it and tells nobody', () => {
    const h = phone(addTerminal('t1'))
    h.engine.run([OPEN_OVERVIEW, { kind: WmCommandKind.LayerEscape }])
    expect(h.engine.layers).toEqual([])
    expect(h.engine.focusedId).toBe('t1')
  })

  test('opens only on a single-app output and closes when the output stops being one', () => {
    const desktop = createEngine()
    desktop.engine.run([addTerminal('t1'), OPEN_OVERVIEW])
    expect(desktop.engine.layers).toEqual([])

    const wide = phone(addTerminal('t1'))
    wide.engine.run([OPEN_OVERVIEW])
    wide.engine.run([
      { kind: WmCommandKind.SetViewport, output: MAIN_OUTPUT, viewport: DEFAULT_VIEWPORT },
    ])
    expect(wide.engine.layers).toEqual([])
    expect(visibleIds(wide)).toEqual(['t1'])

    const fine = phone(addTerminal('t1'))
    const viewport = { ...MOBILE_VIEWPORT, coarsePointer: false }
    fine.engine.run([
      OPEN_OVERVIEW,
      { kind: WmCommandKind.SetViewport, output: MAIN_OUTPUT, viewport },
    ])
    expect(fine.engine.layers).toEqual([])
    expect(fine.engine.focusedId).toBe('t1')
  })
})

describe('Touch keys', () => {
  test('show while a terminal is in front', () => {
    const h = phone(addTerminal('t1'))
    const keys = () => h.engine.frame.get().keysVisible
    expect(keys()).toBe(true)
    h.engine.run([addWayland('wl-1', SIZE)])
    expect(keys()).toBe(false)
    h.engine.run([{ kind: WmCommandKind.Focus, id: 't1' }])
    expect(keys()).toBe(true)
  })

  test('follow the front app, not the overview holding focus', () => {
    const h = phone(addTerminal('t1'))
    h.engine.run([OPEN_OVERVIEW])
    expect(h.engine.frame.get().keysVisible).toBe(true)
  })

  test('stay hidden on an empty phone and while its only app is a Wayland client', () => {
    const h = phone()
    expect(h.engine.frame.get().keysVisible).toBe(false)
    h.engine.run([addWayland('wl-1', SIZE)])
    expect(h.engine.frame.get().keysVisible).toBe(false)
  })
})
