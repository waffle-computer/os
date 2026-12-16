import { describe, expect, test } from 'bun:test'
import {
  LayoutConst,
  LayoutMode,
  MAIN_OUTPUT,
  ShellMode,
  WindowStateFlag,
  WindowStateKey,
  WmCommandKind,
  type WmCommand,
} from '../../../src/wm'
import { addTerminal, addWayland, clearLog, createEngine, type EngineHarness } from './harness'

const SIZE = { width: 400, height: 300 }
const WORK = { x: 0, y: 0, width: 1280, height: 720 }
const next: WmCommand = { kind: WmCommandKind.FocusAdjacent, delta: 1 }
const prev: WmCommand = { kind: WmCommandKind.FocusAdjacent, delta: -1 }

function consoleEngine(...ids: string[]): EngineHarness {
  const h = createEngine({ shell: ShellMode.Console })
  h.engine.run(ids.map((id) => addWayland(id, SIZE)))
  clearLog(h.log)
  return h
}

/** Which window is presented (`null`: the console is in front). */
function presented(h: EngineHarness): string | null {
  const frame = h.engine.frame.get()
  const visible = Array.from(frame.windows.values()).filter((view) => view.visible)
  expect(visible.length).toBeLessThanOrEqual(1)
  if (frame.consoleFocused) {
    expect(visible).toEqual([])
    expect(frame.focusedId).toBeNull()
    return null
  }
  expect(visible[0]?.id).toBe(frame.focusedId!)
  return frame.focusedId
}

describe('Console mode (kiosk)', () => {
  test('the console is in front until a client maps, then the client fills the stage', () => {
    const h = createEngine({ shell: ShellMode.Console })
    expect(h.engine.frame.get().consoleFocused).toBe(true)
    h.engine.run([addWayland('wl-1', SIZE)])
    expect(presented(h)).toBe('wl-1')
    const view = h.engine.frame.get().windows.get('wl-1')!
    expect(view.rect).toEqual(WORK)
    expect(view.borderless).toBe(true)
    expect(h.log.configures.at(-1)).toMatchObject({
      id: 'wl-1',
      width: WORK.width,
      height: WORK.height,
      states: [WindowStateFlag.Maximized, WindowStateFlag.Activated],
    })
  })

  test('focus steps cycle over the console and clients in open order without oscillating', () => {
    const h = consoleEngine('wl-1', 'wl-2', 'wl-3')
    expect(presented(h)).toBe('wl-3')
    const forward = Array.from({ length: 4 }, () => {
      h.engine.run([next])
      return presented(h)
    })
    expect(forward).toEqual([null, 'wl-1', 'wl-2', 'wl-3'])
    h.engine.run([next])
    const backward = Array.from({ length: 4 }, () => {
      h.engine.run([prev])
      return presented(h)
    })
    expect(backward).toEqual(['wl-3', 'wl-2', 'wl-1', null])
    // The console coming to the front is a focus change to no window.
    expect(h.log.focusChanged.at(-1)).toBeNull()
  })

  test('closing the presented client shows the next most recent one, then the console', () => {
    const h = consoleEngine('wl-1', 'wl-2')
    h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'wl-2' }])
    expect(presented(h)).toBe('wl-1')
    h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'wl-1' }])
    expect(presented(h)).toBeNull()
    // A client that maps after the console came back is presented again.
    h.engine.run([addWayland('wl-3', SIZE)])
    expect(presented(h)).toBe('wl-3')
  })

  test('focusing a client from the console presents it; an unfocused map does not', () => {
    const h = consoleEngine('wl-1')
    h.engine.run([next])
    expect(presented(h)).toBeNull()
    h.engine.run([addWayland('wl-2', SIZE, { focus: false })])
    expect(presented(h)).toBeNull()
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'wl-2' }])
    expect(presented(h)).toBe('wl-2')
  })

  test('the kiosk ignores the layout and has no interactive moves', () => {
    const h = consoleEngine('wl-1', 'wl-2')
    h.engine.run([
      { kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Tiling },
    ])
    expect(presented(h)).toBe('wl-2')
    expect(h.engine.frame.get().windows.get('wl-2')!.rect).toEqual(WORK)
    h.engine.run([
      { kind: WmCommandKind.BeginMove, id: 'wl-2' },
      { kind: WmCommandKind.PointerDelta, dx: 40, dy: 40 },
      { kind: WmCommandKind.EndInteraction },
    ])
    expect(h.engine.frame.get().windows.get('wl-2')!.rect).toEqual(WORK)
  })
})

describe('Desktop mode windows', () => {
  const zOf = (h: EngineHarness, id: string) => h.engine.frame.get().windows.get(id)!.zIndex

  test('every window raises when it takes focus, terminals included', () => {
    const h = createEngine({ shell: ShellMode.Desktop })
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
    const h = createEngine({ shell: ShellMode.Desktop })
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
    const h = createEngine({ shell: ShellMode.Desktop })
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
