import { describe, expect, test } from 'bun:test'
import {
  buildCursorCssValue,
  CursorUrlManager,
  hitTestSurfaces,
  KeyboardStateTracker,
  LayoutMode,
  mapKeyboardCodeToEvdev,
  matchWmChord,
  TextInputSession,
  utf16OffsetToUtf8Bytes,
  utf16RangeToUtf8,
  utf8BytesToUtf16Offset,
  WindowKind,
  WindowStateFlag,
  WindowTree,
  WmChordAction,
  WmEventKind,
  XkbModBit,
  type KeyEventLike,
  type WindowManagerModule,
  type WmHostEvent,
} from '../../../src/wm'

interface FakeMount {
  readonly label: string
}

function makeKeyEvent(patch: Partial<KeyEventLike> & { code: string }): KeyEventLike {
  const locked = new Set<string>()
  return {
    code: patch.code,
    key: patch.key ?? patch.code,
    repeat: patch.repeat ?? false,
    isComposing: patch.isComposing ?? false,
    altKey: patch.altKey ?? false,
    ctrlKey: patch.ctrlKey ?? false,
    shiftKey: patch.shiftKey ?? false,
    metaKey: patch.metaKey ?? false,
    getModifierState: patch.getModifierState ?? ((m) => locked.has(m)),
  }
}

describe('WindowTree contract and WM swaps', () => {
  test('preserves mount identity, focus, and coalesces redundant configure calls across WM swaps', () => {
    const configures: { id: string; w: number; h: number; states: readonly number[] }[] = []
    const focusHistory: (string | null)[] = []
    const tree = new WindowTree<FakeMount>({
      onConfigure: (id, w, h, states) => configures.push({ id, w, h, states }),
      onFocusChanged: (id) => focusHistory.push(id),
    })

    const termMount: FakeMount = { label: 'ghostty-1' }
    const waylandMount: FakeMount = { label: 'weston-1' }
    tree.addWindow({ id: 'term-1', kind: WindowKind.Terminal, title: 'tty1', mount: termMount })
    tree.addWindow({
      id: 'wl-1',
      kind: WindowKind.Wayland,
      title: 'simple-shm',
      mount: waylandMount,
    })
    expect(tree.focusedId).toBe('wl-1')

    let firstAborted = false
    const seenByFirst: string[] = []
    const seenBySecond: FakeMount[] = []

    const wmA: WindowManagerModule<FakeMount> = {
      name: LayoutMode.Floating,
      attach(host, _root, signal) {
        for (const win of host.snapshot().windows) {
          seenByFirst.push(win.id)
          host.configure(win.id, 640, 480, [WindowStateFlag.Activated])
          // Identical second configure must be coalesced away.
          host.configure(win.id, 640, 480, [WindowStateFlag.Activated])
        }
        signal.addEventListener('abort', () => {
          firstAborted = true
        })
      },
    }

    const wmB: WindowManagerModule<FakeMount> = {
      name: LayoutMode.Scrolling,
      attach(host) {
        for (const win of host.snapshot().windows) {
          seenBySecond.push(win.mount)
        }
      },
    }

    const root: FakeMount = { label: 'desktop-root' }
    tree.swapManager(wmA, root)
    expect(seenByFirst).toEqual(['term-1', 'wl-1'])
    expect(configures.length).toBe(2)

    tree.swapManager(wmB, root)
    expect(firstAborted).toBe(true)
    expect(tree.activeManagerName).toBe(LayoutMode.Scrolling)
    expect(tree.focusedId).toBe('wl-1')
    // Exact mount references preserved across swap!
    expect(seenBySecond[0]).toBe(termMount)
    expect(seenBySecond[1]).toBe(waylandMount)

    tree.removeWindow('wl-1')
    expect(tree.focusedId).toBe('term-1')
    expect(focusHistory).toEqual(['term-1', 'wl-1', 'term-1'])
    tree.dispose()
  })

  test('updateWindow skips Change events when patched fields are unchanged and emits when any field changes', () => {
    let newTerminalCount = 0
    const tree = new WindowTree<FakeMount>({
      onNewTerminal: () => {
        newTerminalCount++
      },
    })
    const events: WmHostEvent<FakeMount>[] = []
    const abort = new AbortController()
    tree.subscribe((ev) => events.push(ev), abort.signal)

    const baseFields = {
      parentId: 'parent-1',
      title: 'demo',
      appId: 'org.waffle.demo',
      constraints: { minWidth: 200, minHeight: 150, maxWidth: 800, maxHeight: 600 },
      preferredWidth: 320,
      preferredHeight: 240,
      requestedState: { maximized: false, fullscreen: false, minimized: false },
    }
    const initial = tree.addWindow({
      id: 'wl-1',
      kind: WindowKind.Wayland,
      ...baseFields,
      mount: { label: 'mount-1' },
    })
    events.length = 0

    // No-op patches across all fields must return exact existing reference and emit 0 Change events.
    expect(tree.updateWindow('wl-1', {})).toBe(initial)
    expect(
      tree.updateWindow('wl-1', {
        ...baseFields,
        appliedState: { maximized: false, fullscreen: false, minimized: false },
      }),
    ).toBe(initial)
    expect(
      tree.updateWindow('wl-1', {
        constraints: { minWidth: 200 },
        requestedState: { maximized: false },
        appliedState: { fullscreen: false },
      }),
    ).toBe(initial)
    expect(events).toEqual([])
    expect(tree.updateWindow('missing', { title: 'nope' })).toBeUndefined()
    expect(events).toEqual([])

    const changes = [
      { parentId: null },
      { title: '' },
      { appId: 'org.waffle.next' },
      { constraints: { minWidth: 240 } },
      { constraints: { minHeight: 180 } },
      { constraints: { maxWidth: 900 } },
      { constraints: { maxHeight: 700 } },
      { preferredWidth: 400 },
      { preferredHeight: 300 },
      { requestedState: { maximized: true } },
      { requestedState: { fullscreen: true } },
      { requestedState: { minimized: true } },
      { appliedState: { maximized: true } },
      { appliedState: { fullscreen: true } },
      { appliedState: { minimized: true } },
    ]
    let current = initial
    for (const patch of changes) {
      events.length = 0
      const updated = tree.updateWindow('wl-1', patch)
      expect(updated).toBeDefined()
      expect(updated).not.toBe(current)
      expect(events).toEqual([{ kind: WmEventKind.Change, entry: updated! }])
      // Repeating the exact same patch must be a no-op.
      events.length = 0
      expect(tree.updateWindow('wl-1', patch)).toBe(updated)
      expect(events).toEqual([])
      current = updated!
    }

    tree.newTerminal()
    expect(newTerminalCount).toBe(1)

    abort.abort()
    tree.dispose()
  })
})

describe('Input routing, hit-testing, IME UTF-8 mapping, and cursors', () => {
  test('hitTestSurfaces applies inverse CSS transform and respects committed input regions', () => {
    const surfaces = [
      {
        id: 'bottom',
        width: 400,
        height: 400,
        transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
        inputRegion: null,
      },
      {
        id: 'top-scaled',
        width: 100,
        height: 100,
        // Translate (50, 50) + 2x scale -> occupies [50..250, 50..250] in page space
        transform: { a: 2, b: 0, c: 0, d: 2, e: 50, f: 50 },
        // Only top-left 50x50 local quadrant accepts input
        inputRegion: [{ x: 0, y: 0, width: 50, height: 50 }],
      },
    ]
    expect(hitTestSurfaces(surfaces, 110, 90)).toEqual({
      id: 'top-scaled',
      localX: 30,
      localY: 20,
    })

    // Outside top-scaled's inputRegion (local 80, 80) passes through to 'bottom'
    expect(hitTestSurfaces(surfaces, 210, 210)).toEqual({
      id: 'bottom',
      localX: 210,
      localY: 210,
    })
  })

  test('KeyboardStateTracker suppresses DOM repeats, tracks modifiers, releases on blur, and preserves browser chords', () => {
    const tracker = new KeyboardStateTracker()
    expect(mapKeyboardCodeToEvdev('KeyA')).toBe(30)
    expect(mapKeyboardCodeToEvdev('Enter')).toBe(28)

    const down = tracker.onKeyDown(
      makeKeyEvent({
        code: 'KeyA',
        shiftKey: true,
        getModifierState: (m) => m === 'CapsLock',
      }),
    )
    expect(down?.evdev).toBe(30)
    expect(down?.masks.depressed).toBe(XkbModBit.Shift)
    expect(down?.masks.locked).toBe(XkbModBit.Lock)

    // Duplicate DOM repeat suppressed
    expect(tracker.onKeyDown(makeKeyEvent({ code: 'KeyA', repeat: true }))).toBeNull()

    // Blur releases all held keys
    const blur = tracker.releaseAll()
    expect(blur.releasedKeycodes).toEqual([30])
    expect(blur.masks.depressed).toBe(0)
    expect(tracker.heldKeycodes).toEqual([])

    // Capture-phase WM chords match Alt+Shift chords outside composition & repeat,
    // leaving browser Ctrl/Meta, Alt+Arrow navigation, and readline Alt bindings alone
    expect(matchWmChord(makeKeyEvent({ code: 'Enter', altKey: true, shiftKey: true }))).toBe(
      WmChordAction.NewTerminal,
    )
    expect(matchWmChord(makeKeyEvent({ code: 'Space', altKey: true, shiftKey: true }))).toBe(
      WmChordAction.CycleLayout,
    )
    expect(
      matchWmChord(makeKeyEvent({ code: 'Enter', altKey: true, shiftKey: true, repeat: true })),
    ).toBeNull()
    expect(
      matchWmChord(
        makeKeyEvent({ code: 'Enter', altKey: true, shiftKey: true, isComposing: true }),
      ),
    ).toBeNull()
    expect(matchWmChord(makeKeyEvent({ code: 'ArrowLeft', altKey: true }))).toBeNull()
    expect(matchWmChord(makeKeyEvent({ code: 'KeyL', altKey: true }))).toBeNull()
    expect(matchWmChord(makeKeyEvent({ code: 'KeyT', ctrlKey: true }))).toBeNull()
    expect(matchWmChord(makeKeyEvent({ code: 'KeyW', ctrlKey: true }))).toBeNull()
  })

  test('converts UTF-16 ranges to UTF-8 bytes across CJK/emoji and discards stale IME events on focus loss', () => {
    const text = 'hi🚀日本'
    // 'hi' (2 UTF-16, 2 UTF-8), '🚀' (2 UTF-16, 4 UTF-8), '日' (1 UTF-16, 3 UTF-8), '本' (1 UTF-16, 3 UTF-8)
    expect(utf16OffsetToUtf8Bytes(text, 2)).toBe(2)
    expect(utf16OffsetToUtf8Bytes(text, 4)).toBe(6)
    expect(utf16OffsetToUtf8Bytes(text, 5)).toBe(9)
    expect(utf16RangeToUtf8(text, 2, 5)).toEqual({ startByte: 2, endByte: 9 })
    expect(utf8BytesToUtf16Offset(text, 6)).toBe(4)
    expect(utf8BytesToUtf16Offset(text, 9)).toBe(5)

    const ime = new TextInputSession()
    const gen1 = ime.enter('wl-1')
    const preedit = ime.emitPreedit(gen1, '日本', 1)
    expect(preedit?.preeditBeginByte).toBe(3)

    // Focus changes -> late commit from gen1 is discarded!
    const gen2 = ime.enter('wl-2')
    expect(ime.emitCommit(gen1, '日本')).toBeNull()
    const commit = ime.emitCommit(gen2, 'ok')
    expect(commit?.commitText).toBe('ok')
    ime.leave()
    expect(ime.emitCommit(gen2, 'late')).toBeNull()
  })

  test('builds CSS cursor values with 128px cap and revokes replaced object URLs', () => {
    expect(buildCursorCssValue(null)).toBe('none')
    expect(
      buildCursorCssValue({
        url: 'blob:cur1',
        width: 32,
        height: 32,
        hotspotX: 4,
        hotspotY: 6,
        scale: 1,
      }),
    ).toBe('url("blob:cur1") 4 6, auto')
    // Oversized cursor (> 128 logical px) falls back to native 'auto'
    expect(
      buildCursorCssValue({
        url: 'blob:huge',
        width: 256,
        height: 256,
        hotspotX: 0,
        hotspotY: 0,
        scale: 1,
      }),
    ).toBe('auto')

    const revoked: string[] = []
    const mgr = new CursorUrlManager((url) => revoked.push(url))
    mgr.replace('blob:1')
    mgr.replace('blob:2')
    expect(revoked).toEqual(['blob:1'])
    mgr.dispose()
    expect(revoked).toEqual(['blob:1', 'blob:2'])
  })
})
