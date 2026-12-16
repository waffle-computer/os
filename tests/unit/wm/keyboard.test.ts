import { describe, expect, test } from 'bun:test'
import {
  KeyForwardResult,
  LayerKind,
  LayoutMode,
  MAIN_OUTPUT,
  ShellMode,
  WindowKind,
  WmCommandKind,
  type KeyboardClient,
  type KeyForwardResultValue,
  type LayerEntry,
} from '../../../src/wm'
import { FakeEvent, type FakeEventInit } from './fake-dom'
import { addTerminal, addWayland, createViews, type ViewHarness } from './harness'

const CHORD = { altKey: true, shiftKey: true }

interface ClientLog {
  readonly downs: string[]
  readonly ups: string[]
  blurs: number
}

function fakeClient(result: KeyForwardResultValue): { client: KeyboardClient; log: ClientLog } {
  const log: ClientLog = { downs: [], ups: [], blurs: 0 }
  const client: KeyboardClient = {
    keyDown: (event) => {
      log.downs.push(event.code)
      return result
    },
    keyUp: (event) => {
      log.ups.push(event.code)
      return result !== KeyForwardResult.Ignored
    },
    blur: () => {
      log.blurs++
    },
  }
  return { client, log }
}

function key(h: ViewHarness, type: 'keydown' | 'keyup', init: FakeEventInit): FakeEvent {
  const event = new FakeEvent(type, init)
  const target = h.doc.activeElement ?? h.doc.body
  target.dispatchEvent(event)
  return event
}

function press(h: ViewHarness, init: FakeEventInit): { down: FakeEvent; up: FakeEvent } {
  return { down: key(h, 'keydown', init), up: key(h, 'keyup', init) }
}

function layer(id: string, kind: LayerEntry['kind'], dismissOnOutside: boolean): LayerEntry {
  return {
    id,
    kind,
    parentId: null,
    connectionGen: kind === LayerKind.PopupChain ? 1 : null,
    holdsFocus: false,
    dismissOnEscape: true,
    dismissOnOutside,
  }
}

function withWindows(): ViewHarness {
  const h = createViews()
  h.mount(addTerminal('term-1'))
  h.mount(addTerminal('term-2'))
  h.mount(addWayland('wl-1', { width: 400, height: 300 }))
  return h
}

/** Windows with a consuming Wayland client focused and the given layers open. */
function withClient(...layers: LayerEntry[]): { h: ViewHarness; log: ClientLog } {
  const h = withWindows()
  const { client, log } = fakeClient(KeyForwardResult.Consumed)
  h.client = client
  h.engine.run(layers.map((entry) => ({ kind: WmCommandKind.OpenLayer, layer: entry })))
  return { h, log }
}

describe('KeyboardRouter', () => {
  test('WM chords run engine commands and swallow their keyup', () => {
    const h = withWindows()
    expect(h.engine.focusedId).toBe('wl-1')
    const { client, log } = fakeClient(KeyForwardResult.Consumed)
    h.client = client

    const next = press(h, { ...CHORD, code: 'KeyL', key: 'L' })
    expect(next.down.defaultPrevented).toBe(true)
    expect(next.up.defaultPrevented).toBe(true)
    expect(h.engine.focusedId).toBe('term-1')
    press(h, { ...CHORD, code: 'KeyH', key: 'H' })
    expect(h.engine.focusedId).toBe('wl-1')
    // The client never saw the chord or its release.
    expect(log.downs).toEqual([])
    expect(log.ups).toEqual([])

    const layouts = Array.from({ length: 3 }, () => {
      press(h, { ...CHORD, code: 'Space', key: ' ' })
      return h.engine.layoutOf(MAIN_OUTPUT)
    })
    expect(layouts).toEqual([LayoutMode.Scrolling, LayoutMode.Tiling, LayoutMode.Floating])

    press(h, { ...CHORD, code: 'KeyM', key: 'M' })
    expect(h.engine.get('wl-1')!.requested.maximized).toBe(true)
    press(h, { ...CHORD, code: 'Enter', key: 'Enter' })
    expect(h.newTerminals).toBe(1)
    press(h, { ...CHORD, code: 'KeyQ', key: 'Q' })
    expect(h.log.closes).toEqual(['wl-1'])

    // Auto-repeat is not a chord.
    const repeat = key(h, 'keydown', { ...CHORD, code: 'KeyL', key: 'L', repeat: true })
    expect(h.engine.focusedId).toBe('wl-1')
    expect(log.downs).toEqual(['KeyL'])
    expect(repeat.defaultPrevented).toBe(true)
  })

  test('Console mode keeps only focus and close chords', () => {
    const h = withWindows()
    h.engine.run([{ kind: WmCommandKind.SetShell, shell: ShellMode.Console }])
    const layoutChord = press(h, { ...CHORD, code: 'Space', key: ' ' })
    expect(layoutChord.down.defaultPrevented).toBe(false)
    expect(h.engine.layoutOf(MAIN_OUTPUT)).toBe(LayoutMode.Floating)
    const newTerminal = press(h, { ...CHORD, code: 'Enter', key: 'Enter' })
    expect(newTerminal.down.defaultPrevented).toBe(false)
    expect(h.newTerminals).toBe(0)
    for (const code of ['KeyC', 'KeyF']) {
      const inactive = press(h, { ...CHORD, code, key: code.slice(-1) })
      expect(inactive.down.defaultPrevented).toBe(false)
    }
    expect(h.consoleToggles).toBe(0)
    expect(h.engine.get('wl-1')!.requested.fullscreen).toBe(false)
    // From the last-opened window, the next target is the console, then windows in open order.
    const steps = Array.from({ length: 4 }, () => {
      const focusNext = press(h, { ...CHORD, code: 'KeyL', key: 'L' })
      expect(focusNext.down.defaultPrevented).toBe(true)
      return h.engine.focusedId
    })
    expect(steps).toEqual([null, 'term-1', 'term-2', 'wl-1'])
  })

  test('Desktop mode chords toggle the console and full screen', () => {
    const h = withWindows()
    const toggle = press(h, { ...CHORD, code: 'KeyC', key: 'C' })
    expect(toggle.down.defaultPrevented).toBe(true)
    expect(h.consoleToggles).toBe(1)
    press(h, { ...CHORD, code: 'KeyF', key: 'F' })
    expect(h.engine.get('wl-1')!.requested.fullscreen).toBe(true)
    press(h, { ...CHORD, code: 'KeyF', key: 'F' })
    expect(h.engine.get('wl-1')!.requested.fullscreen).toBe(false)
  })

  test('IME composition passes through untouched, even Escape over an open layer', () => {
    const h = withWindows()
    const { client, log } = fakeClient(KeyForwardResult.Consumed)
    h.client = client
    h.engine.run([
      { kind: WmCommandKind.OpenLayer, layer: layer('menu', LayerKind.Launcher, true) },
    ])
    const composing = [
      { key: 'Escape', code: 'Escape', isComposing: true },
      { key: 'Process', code: 'KeyA' },
      { key: 'a', code: 'KeyA', keyCode: 229 },
      { ...CHORD, key: 'L', code: 'KeyL', isComposing: true },
    ]
    for (const init of composing) {
      const down = key(h, 'keydown', init)
      expect(down.defaultPrevented).toBe(false)
      expect(down.propagationStopped).toBe(false)
    }
    expect(h.engine.layers.map((l) => l.id)).toEqual(['menu'])
    expect(h.engine.focusedId).toBe('wl-1')
    expect(log.downs).toEqual([])
  })

  test('keys reach the focused Wayland client by its forward result; terminals keep theirs', () => {
    const h = withWindows()
    const cases: [KeyForwardResultValue, boolean, boolean][] = [
      [KeyForwardResult.Consumed, true, true],
      [KeyForwardResult.KeepDefault, false, true],
      [KeyForwardResult.Ignored, false, false],
    ]
    for (const [result, prevented, stopped] of cases) {
      const { client, log } = fakeClient(result)
      h.client = client
      const { down, up } = press(h, { key: 'a', code: 'KeyA' })
      expect(log.downs).toEqual(['KeyA'])
      expect(log.ups).toEqual(['KeyA'])
      expect(down.defaultPrevented).toBe(prevented)
      expect(down.propagationStopped).toBe(stopped)
      expect(up.defaultPrevented).toBe(result !== KeyForwardResult.Ignored)
    }

    const { client, log } = fakeClient(KeyForwardResult.Consumed)
    h.client = client
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'term-1' }])
    const toTerminal = press(h, { key: 'a', code: 'KeyA' })
    expect(log.downs).toEqual([])
    expect(toTerminal.down.defaultPrevented).toBe(false)
    expect(toTerminal.down.propagationStopped).toBe(false)
  })

  test('Escape closes only the topmost layer and never reaches the client', () => {
    const { h, log } = withClient(
      layer('confirm:1', LayerKind.Confirm, false),
      layer('popup-chain:1', LayerKind.PopupChain, true),
    )
    const first = press(h, { key: 'Escape', code: 'Escape' })
    expect(first.down.defaultPrevented).toBe(true)
    expect(first.up.defaultPrevented).toBe(true)
    expect(h.engine.layers.map((l) => l.id)).toEqual(['confirm:1'])
    expect(h.log.dismissed.map((d) => d.layer.id)).toEqual(['popup-chain:1'])

    press(h, { key: 'Escape', code: 'Escape' })
    expect(h.engine.layers).toEqual([])
    expect(log.downs).toEqual([])
    expect(log.ups).toEqual([])

    // With nothing open, Escape belongs to the client.
    press(h, { key: 'Escape', code: 'Escape' })
    expect(log.downs).toEqual(['Escape'])
  })

  test('Escape during a page Pointer Lock dismisses no layer and goes on to the client', () => {
    const { h, log } = withClient(layer('confirm:1', LayerKind.Confirm, false))
    h.doc.pointerLockElement = h.frameOf('wl-1').findFirst((el) => el.tagName === 'CANVAS')
    press(h, { key: 'Escape', code: 'Escape' })
    expect(h.engine.layers.map((l) => l.id)).toEqual(['confirm:1'])
    expect(log.downs).toEqual(['Escape'])
    expect(log.ups).toEqual(['Escape'])

    // Once the lock is gone, Escape is the layer stack's again.
    h.doc.pointerLockElement = null
    press(h, { key: 'Escape', code: 'Escape' })
    expect(h.engine.layers).toEqual([])
    expect(log.downs).toEqual(['Escape'])
  })

  test('Escape dismisses layers on an engine without Pointer Lock (undefined pointerLockElement)', () => {
    const { h, log } = withClient(layer('confirm:1', LayerKind.Confirm, false))
    h.doc.pointerLockElement = undefined
    press(h, { key: 'Escape', code: 'Escape' })
    expect(h.engine.layers).toEqual([])
    expect(log.downs).toEqual([])
  })

  test('WM chords keep working during a page Pointer Lock', () => {
    const { h, log } = withClient()
    h.doc.pointerLockElement = h.frameOf('wl-1').findFirst((el) => el.tagName === 'CANVAS')
    expect(h.engine.focusedId).toBe('wl-1')
    const next = press(h, { ...CHORD, code: 'KeyL', key: 'L' })
    expect(next.down.defaultPrevented).toBe(true)
    expect(h.engine.focusedId).toBe('term-1')
    expect(log.downs).toEqual([])
  })

  test('window blur releases the client keyboard and forgets swallowed keys', () => {
    const h = withWindows()
    const { client, log } = fakeClient(KeyForwardResult.Consumed)
    h.client = client
    key(h, 'keydown', { ...CHORD, code: 'KeyL', key: 'L' })
    h.engine.run([{ kind: WmCommandKind.Focus, id: 'wl-1' }])
    h.doc.defaultView.dispatchEvent(new FakeEvent('blur'))
    expect(log.blurs).toBe(1)
    // The swallowed chord's keyup now goes to the client like any other key.
    key(h, 'keyup', { code: 'KeyL', key: 'L' })
    expect(log.ups).toEqual(['KeyL'])
    expect(h.engine.get('wl-1')!.kind).toBe(WindowKind.Wayland)
  })
})
