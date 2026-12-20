import { describe, expect, test } from 'bun:test'
import {
  Keymap,
  KeyForwardResult,
  LayerKind,
  LayoutMode,
  MAIN_OUTPUT,
  ShellMode,
  WindowKind,
  WindowStateKey,
  WM_CATALOGUE,
  WmCommandKind,
  WmShortcut,
  type HostedKeys,
  type KeyboardClient,
  type KeyForwardResultValue,
  type LayerEntry,
} from '../../../src/wm'
import { US_OPTION_SHIFT } from '../../mac-keyboard'
import { FakeDocument, FakeEvent, type FakeElement, type FakeEventInit } from './fake-dom'
import {
  addTerminal,
  addWayland,
  createViews,
  MOBILE_VIEWPORT,
  type ViewHarness,
  type ViewHarnessInit,
} from './harness'

const CHORD = { altKey: true, shiftKey: true }

interface ClientLog {
  readonly downs: string[]
  readonly ups: string[]
  blurs: number
}

function fakeClient(
  h: ViewHarness,
  result: KeyForwardResultValue,
): { client: KeyboardClient; log: ClientLog } {
  const log: ClientLog = { downs: [], ups: [], blurs: 0 }
  const surface = h.frameOf('wl-1').findFirst((el) => el.tagName === 'CANVAS')!
  surface.focus()
  const client: KeyboardClient = {
    acceptsInput: (target) => target === (surface as unknown as EventTarget),
    ownsImeField: () => false,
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

function withWindows(init?: ViewHarnessInit): ViewHarness {
  const h = createViews(init)
  h.mount(addTerminal('term-1'))
  h.mount(addTerminal('term-2'))
  h.mount(addWayland('wl-1', { width: 400, height: 300 }))
  return h
}

/** Windows with a consuming Wayland client focused and the given layers open. */
function withClient(...layers: LayerEntry[]): { h: ViewHarness; log: ClientLog } {
  const h = withWindows()
  const { client, log } = fakeClient(h, KeyForwardResult.Consumed)
  h.client = client
  h.engine.run(layers.map((entry) => ({ kind: WmCommandKind.OpenLayer, layer: entry })))
  return { h, log }
}

describe('KeyboardRouter', () => {
  test('WM chords run engine commands and swallow their keyup', () => {
    const h = withWindows()
    expect(h.engine.focusedId).toBe('wl-1')
    const { client, log } = fakeClient(h, KeyForwardResult.Consumed)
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
    const { client, log } = fakeClient(h, KeyForwardResult.Consumed)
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
      const { client, log } = fakeClient(h, result)
      h.client = client
      const { down, up } = press(h, { key: 'a', code: 'KeyA' })
      expect(log.downs).toEqual(['KeyA'])
      expect(log.ups).toEqual(['KeyA'])
      expect(down.defaultPrevented).toBe(prevented)
      expect(down.propagationStopped).toBe(stopped)
      expect(up.defaultPrevented).toBe(result !== KeyForwardResult.Ignored)
    }

    const { client, log } = fakeClient(h, KeyForwardResult.Consumed)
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
    const { client, log } = fakeClient(h, KeyForwardResult.Consumed)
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

const SCOPE_CONTEXT = 'Scope'

const ScopeCommand = {
  Escape: 'scope.escape',
  Key: 'scope.key',
} as const

interface Scope {
  readonly h: ViewHarness
  readonly log: ClientLog
  readonly keys: HostedKeys
  readonly element: FakeElement
  readonly calls: string[]
}

/** A hosted scope (like a skin's panel) holding DOM focus while a Wayland client has WM focus. */
function withScope(...layers: LayerEntry[]): Scope {
  const { h, log } = withClient(...layers)
  return { h, log, ...attachScope(h) }
}

/** Gives `h` a focused scope that has Escape and the A key. */
function attachScope(h: ViewHarness): Pick<Scope, 'keys' | 'element' | 'calls'> {
  const keys = h.views.keys(h.doc as unknown as Document)!
  const calls: string[] = []
  const record = (command: string) => () => {
    calls.push(command)
    return true
  }
  const element = h.doc.createElement('div')
  h.doc.body.append(element)
  keys.scope(element as unknown as HTMLElement, {
    bindings: [
      { keys: 'Escape', command: ScopeCommand.Escape, context: SCOPE_CONTEXT },
      { keys: 'A', command: ScopeCommand.Key, context: SCOPE_CONTEXT },
    ],
    context: SCOPE_CONTEXT,
    commands: {
      [ScopeCommand.Escape]: record(ScopeCommand.Escape),
      [ScopeCommand.Key]: record(ScopeCommand.Key),
    },
  })
  element.focus()
  return { keys, element, calls }
}

describe('KeyboardRouter priority with hosted scopes', () => {
  test('one keydown and one keyup listener own a document, with scopes attached', () => {
    const { h } = withScope()
    expect(h.doc.body.listenerCount('keydown')).toBe(1)
    expect(h.doc.body.listenerCount('keyup')).toBe(1)
  })

  test('IME composition never reaches a scope or the client', () => {
    const { h, log, calls } = withScope()
    const down = key(h, 'keydown', { key: 'a', code: 'KeyA', isComposing: true })
    expect(down.defaultPrevented).toBe(false)
    expect(calls).toEqual([])
    expect(log.downs).toEqual([])
  })

  test('Pointer Lock Escape goes to the client and layer Escape to the stack, before any scope', () => {
    const { h, log, calls } = withScope(layer('confirm:1', LayerKind.Confirm, false))
    h.doc.pointerLockElement = h.frameOf('wl-1').findFirst((el) => el.tagName === 'CANVAS')
    press(h, { key: 'Escape', code: 'Escape' })
    expect(log.downs).toEqual(['Escape'])
    expect(h.engine.layers.map((l) => l.id)).toEqual(['confirm:1'])

    h.doc.pointerLockElement = null
    press(h, { key: 'Escape', code: 'Escape' })
    expect(h.engine.layers).toEqual([])
    expect(calls).toEqual([])

    // With no lock and no layer, Escape is the focused scope's.
    const scoped = press(h, { key: 'Escape', code: 'Escape' })
    expect(scoped.down.defaultPrevented).toBe(true)
    expect(scoped.up.defaultPrevented).toBe(true)
    expect(calls).toEqual([ScopeCommand.Escape])
    expect(log.downs).toEqual(['Escape'])
    expect(log.ups).toEqual(['Escape'])
  })

  test('a scope binding beats the focused Wayland client, press and release', () => {
    const { h, log, calls } = withScope()
    const taken = press(h, { key: 'a', code: 'KeyA' })
    expect(calls).toEqual([ScopeCommand.Key])
    expect(taken.down.defaultPrevented).toBe(true)
    expect(taken.up.defaultPrevented).toBe(true)
    expect(log.downs).toEqual([])
    expect(log.ups).toEqual([])

    // Unbound keys stay with the control. Only the selected surface admits guest presses.
    press(h, { key: 'b', code: 'KeyB' })
    h.frameOf('wl-1')
      .findFirst((el) => el.tagName === 'CANVAS')!
      .focus()
    press(h, { key: 'a', code: 'KeyA' })
    expect(log.downs).toEqual(['KeyA'])
    expect(calls).toEqual([ScopeCommand.Key])
  })

  test('window manager chords still work while a scope has focus', () => {
    const { h, log } = withScope()
    press(h, { ...CHORD, code: 'KeyL', key: 'L' })
    expect(h.engine.focusedId).toBe('term-1')
    expect(log.downs).toEqual([])
  })

  test('browser, readline and over-modified chords pass to the client', () => {
    const { h, log } = withClient()
    const passes: FakeEventInit[] = [
      { altKey: true, code: 'ArrowLeft', key: 'ArrowLeft' },
      { altKey: true, code: 'KeyL', key: 'l' },
      { ctrlKey: true, code: 'KeyT', key: 't' },
      { ctrlKey: true, code: 'KeyW', key: 'w' },
      { ...CHORD, ctrlKey: true, code: 'KeyL', key: 'L' },
      { ...CHORD, metaKey: true, code: 'KeyL', key: 'L' },
    ]
    for (const init of passes) press(h, init)
    expect(log.downs).toEqual(['ArrowLeft', 'KeyL', 'KeyT', 'KeyW', 'KeyL', 'KeyL'])
    expect(h.engine.focusedId).toBe('wl-1')
  })

  test.each([
    ['a layer Escape', null],
    ['a Pointer Lock Escape', 'lock'],
  ] as const)('%s also ends a half-typed scope chord', (_name, lock) => {
    const { h, log, keys, calls } = withScope(layer('confirm:1', LayerKind.Confirm, false))
    keys.addKeymap([{ keys: 'Mod+K Mod+C', command: ScopeCommand.Key, context: SCOPE_CONTEXT }])
    const first = press(h, { ctrlKey: true, key: 'k', code: 'KeyK' })
    expect(log.downs).toEqual([])
    expect(first.down.defaultPrevented).toBe(true)
    if (lock)
      h.doc.pointerLockElement = h.frameOf('wl-1').findFirst((el) => el.tagName === 'CANVAS')
    press(h, { key: 'Escape', code: 'Escape' })

    // The second stroke no longer completes the chord and stays with the scope.
    press(h, { ctrlKey: true, key: 'c', code: 'KeyC' })
    expect(calls).toEqual([])
    expect(log.downs).not.toContain('KeyC')
  })

  test('the auto-repeat of a held window manager chord is swallowed, not run again', () => {
    const { h, log } = withClient()
    key(h, 'keydown', { ...CHORD, code: 'KeyL', key: 'L' })
    const focused = h.engine.focusedId
    expect(focused).not.toBe('wl-1')
    const held = key(h, 'keydown', { ...CHORD, code: 'KeyL', key: 'L', repeat: true })
    key(h, 'keyup', { ...CHORD, code: 'KeyL', key: 'L' })
    expect(h.engine.focusedId).toBe(focused)
    expect(held.defaultPrevented).toBe(true)
    expect(log.downs).toEqual([])
  })

  test('a removed keymap stops matching on live documents', () => {
    const { h, log, keys, calls } = withScope()
    const remove = keys.addKeymap([
      { keys: 'B', command: ScopeCommand.Key, context: SCOPE_CONTEXT },
    ])
    press(h, { key: 'b', code: 'KeyB' })
    remove()
    press(h, { key: 'b', code: 'KeyB' })
    expect(calls).toEqual([ScopeCommand.Key])
    expect(log.downs).toEqual([])
  })
})

describe('On a Mac', () => {
  /** What Option+Shift types there, where a shortcut has the key. */
  const ASCII = [
    ['French', 'Minus', ']'],
    ['Italian', 'BracketLeft', '{'],
    ['Italian', 'BracketRight', '}'],
    ['Polish', 'BracketRight', '}'],
    ['French', 'KeyL', '|'],
    ['Ukrainian', 'KeyH', '{'],
  ] as const
  const SHORTCUT_CODES = WM_CATALOGUE.flatMap(({ keys }) => keys?.match(/\[(\w+)\]$/)?.[1] ?? [])

  function onMac(): { h: ViewHarness; log: ClientLog } {
    const h = withWindows({ platform: 'mac' })
    const { client, log } = fakeClient(h, KeyForwardResult.Consumed)
    h.client = client
    return { h, log }
  }

  test.each(ASCII)('%s: Option+Shift+%s types %s and runs nothing', (_layout, code, typed) => {
    const { h, log } = onMac()
    const frame = h.engine.frame.get()
    press(h, { ...CHORD, code, key: typed })
    expect(log.downs).toEqual([code])
    expect(log.ups).toEqual([code])
    expect(h.engine.focusedId).toBe('wl-1')
    expect(h.engine.frame.get()).toBe(frame)

    h.engine.run([{ kind: WmCommandKind.Focus, id: 'term-1' }])
    const inTerminal = h.engine.frame.get()
    const { down, up } = press(h, { ...CHORD, code, key: typed })
    expect([down.defaultPrevented, up.defaultPrevented]).toEqual([false, false])
    expect([down.propagationStopped, up.propagationStopped]).toEqual([false, false])
    expect(h.engine.frame.get()).toBe(inTerminal)
    expect(h.log.reports).toEqual([])
  })

  test('every shortcut works on the US layout, and none takes an ASCII character', () => {
    expect(Object.keys(US_OPTION_SHIFT).toSorted()).toEqual(SHORTCUT_CODES.toSorted())
    const taken = (platform: 'mac' | 'linux', code: string, typed: string) => {
      // A phone has the one shortcut that a desktop leaves to the page.
      const h = createViews({ platform, viewport: MOBILE_VIEWPORT })
      h.mount(addTerminal('term-1'))
      const { down, up } = press(h, { ...CHORD, code, key: typed })
      expect(up.defaultPrevented).toBe(down.defaultPrevented)
      return down.defaultPrevented
    }
    for (const code of SHORTCUT_CODES) {
      expect([code, taken('mac', code, US_OPTION_SHIFT[code]!)]).toEqual([code, true])
      for (const typed of ['!', 'A', ']', '~']) {
        expect([code, typed, taken('mac', code, typed)]).toEqual([code, typed, false])
        expect([code, typed, taken('linux', code, typed)]).toEqual([code, typed, true])
      }
    }
    // Every layout types a space without Option.
    expect(taken('mac', 'Space', ' ')).toBe(true)
  })

  test('a dead key is the page’s, which Firefox reports with an ordinary key code', () => {
    const { h, log } = onMac()
    const faroese = { ...CHORD, code: 'BracketRight', key: 'Dead', keyCode: 221 }
    press(h, faroese)
    expect(log.downs).toEqual(['BracketRight'])
    expect(log.ups).toEqual(['BracketRight'])

    h.engine.run([{ kind: WmCommandKind.Focus, id: 'term-1' }])
    const { down, up } = press(h, faroese)
    expect([down.defaultPrevented, up.defaultPrevented]).toEqual([false, false])
    expect([down.propagationStopped, up.propagationStopped]).toEqual([false, false])
    expect(h.log.reports).toEqual([])
  })

  test('a held character repeats and is let go where it was typed', () => {
    const { h, log } = onMac()
    const typed = { ...CHORD, code: 'KeyL', key: '|' }
    key(h, 'keydown', typed)
    key(h, 'keydown', { ...typed, repeat: true })
    // The layout changed under the finger: a repeat still runs nothing.
    key(h, 'keydown', { ...typed, key: US_OPTION_SHIFT.KeyL!, repeat: true })
    key(h, 'keyup', typed)
    expect(log.downs).toEqual(['KeyL', 'KeyL', 'KeyL'])
    expect(log.ups).toEqual(['KeyL'])
    expect(h.engine.focusedId).toBe('wl-1')
  })

  test('a held shortcut runs once and types nothing, whatever its key types next', () => {
    const { h, log } = onMac()
    key(h, 'keydown', { ...CHORD, code: 'KeyL', key: US_OPTION_SHIFT.KeyL! })
    const focused = h.engine.focusedId
    expect(focused).not.toBe('wl-1')
    const repeats = [
      key(h, 'keydown', { ...CHORD, code: 'KeyL', key: '|', repeat: true }),
      key(h, 'keydown', { code: 'KeyL', key: 'l', repeat: true }),
      key(h, 'keyup', { code: 'KeyL', key: 'l' }),
    ]
    expect(repeats.map((event) => event.defaultPrevented)).toEqual([true, true, true])
    expect(h.engine.focusedId).toBe(focused)
    expect(log.downs.concat(log.ups)).toEqual([])
  })

  test('a binding without Option still has its character', () => {
    const { h, log } = onMac()
    const { calls } = attachScope(h)
    press(h, { code: 'KeyA', key: 'a' })
    expect(calls).toEqual([ScopeCommand.Key])
    expect(log.downs).toEqual([])
  })
})

describe('Keymap labels', () => {
  test('macOS shows symbols; other platforms spell keys out', () => {
    expect(new Keymap('mac').label(WmShortcut.NewTerminal)).toBe('⌥ ⇧ ↵')
    expect(new Keymap('mac').label(WmShortcut.ToggleConsole)).toBe('⌥ ⇧ C')
    expect(new Keymap('linux').label(WmShortcut.NewTerminal)).toBe('Alt+Shift+Enter')
    expect(new Keymap('windows').label(WmShortcut.CycleLayout)).toBe('Alt+Shift+Space')
    expect(new Keymap('linux').label('nothing.bound')).toBeNull()
  })

  test('added bindings get labels until they are removed', () => {
    const keymap = new Keymap('linux')
    const remove = keymap.add([{ keys: 'Mod+K', command: 'scope.palette' }])
    expect(keymap.label('scope.palette')).toBe('Ctrl+K')
    remove()
    expect(keymap.label('scope.palette')).toBeNull()
  })

  test('a rejected table leaves the keymap and live documents unchanged', () => {
    const { h, keys, calls } = withScope()
    expect(() =>
      keys.addKeymap([{ keys: 'Nope+B', command: ScopeCommand.Key, context: SCOPE_CONTEXT }]),
    ).toThrow()
    press(h, { key: 'a', code: 'KeyA' })
    expect(calls).toEqual([ScopeCommand.Key])
    expect(keys.label(WmShortcut.NewTerminal)).not.toBeNull()

    const keymap = new Keymap('linux')
    expect(() => keymap.add([{ keys: 'Mod+', command: 'scope.bad' }])).toThrow()
    keymap.add([{ keys: 'Mod+K', command: 'scope.palette' }])
    expect(keymap.label('scope.palette')).toBe('Ctrl+K')
  })

  test('publishes once per live dispatcher without redundant compilation and skips empty tables', () => {
    const keymap = new Keymap('linux')
    const doc = new FakeDocument()
    const owner = new AbortController()
    const dispatcher = keymap.dispatcher(doc as unknown as Document, owner.signal)
    let setCalls = 0
    const origSet = dispatcher.setKeymap.bind(dispatcher)
    Object.assign(dispatcher, {
      setKeymap(entries: Parameters<typeof dispatcher.setKeymap>[0]) {
        setCalls++
        return origSet(entries)
      },
    })

    const noop = keymap.add([])
    noop()
    expect(setCalls).toBe(0)

    const remove = keymap.add([{ keys: 'Mod+K', command: 'scope.palette' }])
    expect(setCalls).toBe(1)
    expect(keymap.label('scope.palette')).toBe('Ctrl+K')

    expect(() => keymap.add([{ keys: 'BadMod+K', command: 'scope.bad' }])).toThrow()
    expect(setCalls).toBe(2)
    expect(keymap.label('scope.bad')).toBeNull()
    expect(keymap.label('scope.palette')).toBe('Ctrl+K')

    remove()
    expect(setCalls).toBe(3)
    expect(keymap.label('scope.palette')).toBeNull()
    owner.abort()
  })

  test('frame controls label their shortcuts from the keymap', () => {
    const titles = (platform: 'mac' | 'linux') => {
      const h = createViews({ platform })
      h.mount(addTerminal('term-1'))
      const label = (className: string) => h.part('term-1', className).attributes.get('aria-label')
      const before = [label('wos-win-max'), label('wos-win-fullscreen')]
      h.engine.run([
        { kind: WmCommandKind.ToggleState, id: 'term-1', state: WindowStateKey.Maximized },
      ])
      h.engine.frame.flush()
      return before.concat([label('wos-win-max')])
    }
    expect(titles('linux')).toEqual([
      'Maximize (Alt+Shift+M)',
      'Full screen (Alt+Shift+F)',
      'Restore (Alt+Shift+M)',
    ])
    expect(titles('mac')).toEqual(['Maximize (⌥ ⇧ M)', 'Full screen (⌥ ⇧ F)', 'Restore (⌥ ⇧ M)'])
  })
})

test('retiring the binding releases held client keys exactly once through blur', () => {
  const { h, log } = withClient()
  key(h, 'keydown', { key: 'x', code: 'KeyX' })
  h.presentation.abort()
  key(h, 'keyup', { key: 'x', code: 'KeyX' })
  h.abort.abort()
  expect(log.downs).toEqual(['KeyX'])
  expect(log.blurs).toBe(1)
  expect(log.ups).toEqual([])
})

test('a registered overlay owns keys and nested presses only while its layer is open', () => {
  const { h, log } = withClient()
  const menu = layer('menu', LayerKind.Launcher, true)
  const owner = new AbortController()
  const popover = h.doc.createElement('div')
  const icon = h.doc.createElement('span')
  h.doc.body.append(popover)
  popover.append(icon)
  const register = () =>
    h.views.registerLayerElement(menu.id, popover as unknown as HTMLElement, owner.signal)
  register()
  expect(register).toThrow()
  icon.focus()
  const chord = { ...CHORD, code: 'Enter', key: 'Enter' }
  expect(press(h, chord).down.defaultPrevented).toBe(false)
  h.engine.run([{ kind: WmCommandKind.OpenLayer, layer: menu }])
  icon.dispatchEvent(new FakeEvent('pointerdown'))
  expect(h.engine.layers).toEqual([menu])
  expect(press(h, chord).down.defaultPrevented).toBe(true)
  expect(h.newTerminals).toBe(1)
  expect(log.downs).toEqual([])
  owner.abort()
  expect(press(h, { key: 'Escape', code: 'Escape' }).down.defaultPrevented).toBe(false)
  icon.dispatchEvent(new FakeEvent('pointerdown'))
  expect(h.engine.layers).toEqual([])
  h.abort.abort()
})

test('a sibling pointer lock has no claim on the selected guest keyboard', () => {
  const { h, log } = withClient(layer('menu', LayerKind.Launcher, true))
  const other = h.doc.createElement('canvas')
  h.doc.body.append(other)
  other.focus()
  h.doc.pointerLockElement = other
  expect(press(h, { key: 'Escape', code: 'Escape' }).down.defaultPrevented).toBe(false)
  expect(h.engine.layers).toHaveLength(1)
  expect(log.downs).toEqual([])
  h.abort.abort()
})

describe('shortcut ownership by focus node', () => {
  function controls() {
    const h = createViews()
    h.mount(addTerminal('client'))
    const keys = h.views.keys(h.doc as unknown as Document)!
    const control = () => {
      const el = h.doc.createElement('button')
      h.root.append(el)
      return el as unknown as HTMLElement
    }
    const stroke = (code: string) => press(h, { code, key: code }).down.defaultPrevented
    return { h, keys, control, stroke }
  }

  test('a context-free binding for a root command stays under its own element and aliases', () => {
    const { h, keys, control, stroke } = controls()
    const one = control()
    const alias = control()
    const two = control()
    const scope = keys.scope(one, { bindings: [{ keys: 'F8', command: WmShortcut.CloseFocused }] })
    const detach = scope.attach(alias)
    two.focus()
    expect(stroke('F8')).toBe(false)
    expect(h.log.closes).toEqual([])
    alias.focus()
    expect(stroke('F8')).toBe(true)
    detach()
    expect(stroke('F8')).toBe(false)
    one.focus()
    expect(stroke('F8')).toBe(true)
    expect(h.log.closes).toEqual(['client', 'client'])
    h.abort.abort()
  })

  test('two instances can reuse one entry without sharing their other bindings', () => {
    const { h, keys, control, stroke } = controls()
    const shared = { keys: 'F7', command: ScopeCommand.Key, context: SCOPE_CONTEXT }
    const calls: string[] = []
    const counter = (code: string) => {
      const element = control()
      const scope = keys.scope(element, {
        context: SCOPE_CONTEXT,
        commands: {
          [ScopeCommand.Key]: () => {
            calls.push(code)
          },
        },
        bindings: [{ ...shared, keys: code }, shared],
      })
      return { element, scope }
    }
    const a = counter('F8')
    const b = counter('F9')
    expect(keys.label(ScopeCommand.Key)).toBe('F8')
    const remove = keys.addKeymap([{ ...shared, keys: 'F10' }])
    for (const key of ['F8', 'F9', 'F7', 'F10']) {
      a.element.focus()
      stroke(key)
      b.element.focus()
      stroke(key)
    }
    expect(calls).toEqual(['F8', 'F9', 'F8', 'F9', 'F8', 'F9'])
    a.scope.dispose()
    expect(keys.label(ScopeCommand.Key)).toBe('F9')
    expect(stroke('F7')).toBe(true)
    remove()
    expect(stroke('F10')).toBe(false)
    b.scope.dispose()
    expect(keys.label(ScopeCommand.Key)).toBeNull()
    h.abort.abort()
  })

  test('an unavailable scope cannot swallow a chord prefix', () => {
    const { h, keys, control, stroke } = controls()
    const one = control()
    const two = control()
    keys.scope(one, { bindings: [{ keys: 'F6 F7', command: WmShortcut.NewTerminal }] })
    two.focus()
    expect(stroke('F6')).toBe(false)
    one.focus()
    expect(stroke('F6')).toBe(true)
    expect(stroke('F7')).toBe(true)
    expect(h.newTerminals).toBe(1)
    h.abort.abort()
  })

  test('a local clear or unbind leaves a global remap intact in other scopes', () => {
    const { h, keys, control, stroke } = controls()
    const one = control()
    const two = control()
    const shared = { keys: 'F7', command: WmShortcut.NewTerminal }
    const remove = keys.addKeymap([shared, { ...shared, keys: 'F8' }])
    keys.scope(one, {
      bindings: [
        { keys: 'F7', command: null },
        { keys: 'F8', unbind: shared.command },
      ],
    })
    keys.scope(two, { bindings: [] })
    one.focus()
    expect(stroke('F7')).toBe(false)
    expect(stroke('F8')).toBe(false)
    two.focus()
    expect(stroke('F7')).toBe(true)
    expect(stroke('F8')).toBe(true)
    expect(h.newTerminals).toBe(2)
    remove()
    expect(stroke('F7')).toBe(false)
    h.abort.abort()
  })
})
