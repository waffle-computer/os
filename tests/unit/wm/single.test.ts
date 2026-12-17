import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  DismissReason,
  FormFactor,
  LayerKind,
  LayoutConst,
  LayoutMode,
  MAIN_OUTPUT,
  OVERVIEW_LAYER,
  Presentation,
  ShellMode,
  WindowStateKey,
  WmCommandKind,
  type LayerEntry,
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
const BEGIN_SWIPE: WmCommand = { kind: WmCommandKind.BeginSwipe, output: MAIN_OUTPUT }
const END_SWIPE: WmCommand = { kind: WmCommandKind.EndInteraction }
const PANEL: LayerEntry = {
  id: 'console-panel',
  kind: LayerKind.ConsolePanel,
  parentId: null,
  connectionGen: null,
  holdsFocus: true,
  dismissOnEscape: true,
  dismissOnOutside: true,
}

function phone(...windows: WmCommand[]): EngineHarness {
  const h = createEngine({ shell: ShellMode.Desktop, viewport: MOBILE_VIEWPORT })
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

  test('a narrow window with a fine pointer, Console mode, or a wide phone keep their presentation', () => {
    const narrow = createEngine({ viewport: { ...MOBILE_VIEWPORT, coarsePointer: false } })
    expect(output(narrow).presentation).toBe(Presentation.Windows)
    expect(output(narrow).formFactor).toBe(FormFactor.Desktop)
    const kiosk = createEngine({ shell: ShellMode.Console, viewport: MOBILE_VIEWPORT })
    expect(output(kiosk).presentation).not.toBe(Presentation.Single)
    const wide = createEngine({ viewport: { ...DEFAULT_VIEWPORT, coarsePointer: true } })
    expect(output(wide).presentation).toBe(Presentation.Windows)
    expect(output(wide).appRect).toBeNull()
  })

  test('a pointer that turns coarse on an unchanged size makes the output a phone', () => {
    const fine = { ...MOBILE_VIEWPORT, coarsePointer: false }
    const h = createEngine({ shell: ShellMode.Desktop, viewport: fine })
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
    const h = createEngine({ shell: ShellMode.Desktop, viewport: MOBILE_VIEWPORT })
    h.engine.run([addWayland('wl-1', SIZE), addWayland('wl-2', SIZE)])
    const app = output(h).appRect!
    const sizes = new Map(h.log.configures.map((call) => [call.id, call]))
    for (const id of ['wl-1', 'wl-2']) {
      expect(sizes.get(id)).toMatchObject({ width: app.width, height: app.height })
    }
  })

  test('a handle swipe draws the previous app until it ends, without counting as a move', () => {
    const h = phone(addTerminal('t1'), addTerminal('t2'), addTerminal('t3'))
    h.engine.run([BEGIN_SWIPE])
    expect(h.engine.interacting).toBe(false)
    expect(visibleIds(h).toSorted()).toEqual(['t2', 't3'])
    expect(view(h, 't3').interacting).toBe(false)
    h.engine.run([{ kind: WmCommandKind.Focus, id: 't2' }, END_SWIPE])
    expect(visibleIds(h)).toEqual(['t2'])
    expect(output(h).recentIds).toEqual(['t2', 't3', 't1'])
  })

  test('a swipe needs a single-app output with a window', () => {
    const empty = phone()
    empty.engine.run([BEGIN_SWIPE, addTerminal('t1'), addTerminal('t2')])
    expect(visibleIds(empty)).toEqual(['t2'])
    const desktop = createEngine()
    desktop.engine.run([addTerminal('t1'), addTerminal('t2'), BEGIN_SWIPE])
    expect(visibleIds(desktop).toSorted()).toEqual(['t1', 't2'])
    desktop.engine.run([{ kind: WmCommandKind.BeginMove, id: 't1' }])
    expect(desktop.engine.interacting).toBe(true)
  })

  test('a swipe outlives a client filling the screen and a layout change', () => {
    const h = phone(addWayland('wl-1', SIZE), addWayland('wl-2', SIZE))
    h.engine.run([BEGIN_SWIPE])
    h.engine.run([
      {
        kind: WmCommandKind.StateRequest,
        id: 'wl-2',
        state: WindowStateKey.Maximized,
        value: true,
      },
      {
        kind: WmCommandKind.StateRequest,
        id: 'wl-2',
        state: WindowStateKey.Fullscreen,
        value: true,
      },
    ])
    expect(visibleIds(h).toSorted()).toEqual(['wl-1', 'wl-2'])
    h.engine.run([
      { kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Tiling },
    ])
    expect(visibleIds(h).toSorted()).toEqual(['wl-1', 'wl-2'])
    h.engine.run([END_SWIPE])
    expect(visibleIds(h)).toEqual(['wl-2'])
  })

  test('a swipe whose app closes carries on with the next one in front', () => {
    const h = phone(addTerminal('t1'), addTerminal('t2'), addTerminal('t3'))
    h.engine.run([BEGIN_SWIPE, { kind: WmCommandKind.RemoveWindow, id: 't3' }])
    expect(visibleIds(h).toSorted()).toEqual(['t1', 't2'])
    h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 't2' }])
    expect(visibleIds(h)).toEqual(['t1'])
    h.engine.run([END_SWIPE, addTerminal('t4'), BEGIN_SWIPE])
    expect(visibleIds(h).toSorted()).toEqual(['t1', 't4'])
  })

  test('pointer deltas during a swipe never resize the front window', () => {
    const h = createEngine({ shell: ShellMode.Desktop })
    h.engine.run([addWayland('wl-1', SIZE, { restoreKey: 'app' })])
    const rect = () => h.engine.serialize().windows[0]!.rect
    const before = rect()
    expect(before).not.toBeNull()
    h.engine.run([
      { kind: WmCommandKind.SetViewport, output: MAIN_OUTPUT, viewport: MOBILE_VIEWPORT },
      {
        kind: WmCommandKind.UpdateWindow,
        id: 'wl-1',
        constraints: { minWidth: 600, minHeight: 500 },
      },
      BEGIN_SWIPE,
      { kind: WmCommandKind.PointerDelta, dx: 30, dy: -40 },
      END_SWIPE,
    ])
    expect(rect()).toEqual(before)
  })

  test('another output changing size or layout leaves a swipe and a move alone', () => {
    const side: WmCommand = {
      kind: WmCommandKind.AttachOutput,
      id: 'side',
      viewport: DEFAULT_VIEWPORT,
    }
    const h = phone(addTerminal('t1'), addTerminal('t2'), side, BEGIN_SWIPE)
    h.engine.run([
      {
        kind: WmCommandKind.SetViewport,
        output: 'side',
        viewport: { ...DEFAULT_VIEWPORT, width: 1000 },
      },
      { kind: WmCommandKind.SetLayout, output: 'side', layout: LayoutMode.Tiling },
    ])
    expect(visibleIds(h).toSorted()).toEqual(['t1', 't2'])

    const desktop = createEngine()
    desktop.engine.run([
      addWayland('wl-1', SIZE),
      side,
      { kind: WmCommandKind.BeginMove, id: 'wl-1' },
    ])
    desktop.engine.run([
      { kind: WmCommandKind.SetLayout, output: 'side', layout: LayoutMode.Tiling },
    ])
    expect(desktop.engine.interacting).toBe(true)
    desktop.engine.run([
      { kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Tiling },
    ])
    expect(desktop.engine.interacting).toBe(false)
  })

  test('leaving the phone ends a swipe', () => {
    const h = phone(addTerminal('t1'), addTerminal('t2'))
    h.engine.run([BEGIN_SWIPE])
    h.engine.run([
      { kind: WmCommandKind.SetViewport, output: MAIN_OUTPUT, viewport: DEFAULT_VIEWPORT },
      { kind: WmCommandKind.SetViewport, output: MAIN_OUTPUT, viewport: MOBILE_VIEWPORT },
    ])
    expect(visibleIds(h)).toEqual(['t2'])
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

    const kiosk = phone(addTerminal('t1'))
    kiosk.engine.run([OPEN_OVERVIEW, { kind: WmCommandKind.SetShell, shell: ShellMode.Console }])
    expect(kiosk.engine.layers).toEqual([])
  })
})

describe('Touch keys', () => {
  test('show while a terminal is in front or the console panel is open', () => {
    const h = phone(addTerminal('t1'))
    const keys = () => h.engine.frame.get().keysVisible
    expect(keys()).toBe(true)
    h.engine.run([addWayland('wl-1', SIZE)])
    expect(keys()).toBe(false)
    h.engine.run([{ kind: WmCommandKind.OpenLayer, layer: PANEL }])
    expect(keys()).toBe(true)
    h.engine.run([
      { kind: WmCommandKind.DismissLayer, id: PANEL.id, reason: DismissReason.Owner },
      { kind: WmCommandKind.Focus, id: 't1' },
    ])
    expect(keys()).toBe(true)
  })

  test('follow the front app, not the overview holding focus', () => {
    const h = phone(addTerminal('t1'))
    h.engine.run([OPEN_OVERVIEW])
    expect(h.engine.frame.get().keysVisible).toBe(true)
  })

  test('show for the console in Console mode until an app is presented', () => {
    const h = createEngine({ shell: ShellMode.Console, viewport: MOBILE_VIEWPORT })
    expect(h.engine.frame.get().keysVisible).toBe(true)
    h.engine.run([addWayland('wl-1', SIZE)])
    expect(h.engine.frame.get().keysVisible).toBe(false)
  })
})
