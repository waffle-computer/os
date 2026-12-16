import { describe, expect, test } from 'bun:test'
import {
  buildCursorCssValue,
  CursorUrlManager,
  hitTestSurfaces,
  KeyboardStateTracker,
  mapKeyboardCodeToEvdev,
  matchWmChord,
  TextInputSession,
  utf16OffsetToUtf8Bytes,
  utf16RangeToUtf8,
  utf8BytesToUtf16Offset,
  WmChordAction,
  XkbModBit,
  type KeyEventLike,
} from '../../../src/wm'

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
