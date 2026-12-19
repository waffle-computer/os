import { expect, test } from 'bun:test'
import { xkbKeymap } from '../../../src/compositor/xkb-keymap'
import { DOM_CODE_TO_EVDEV, KeyboardLayout, mapKeyboardCodeToEvdev } from '../../../src/wm'
import { KEYS_FOR_APPS, KEYS_LEFT_OUT } from '../wm/browser-key-codes'
import { isKeysymName } from './keysym-names'
import { XkbReader } from './xkb-reader'

const NO_MODIFIERS = { depressed: 0, latched: 0, locked: 0, group: 0 }

test('every key that a browser reports has its Linux code or is left out on purpose', () => {
  const codes = Object.keys(KEYS_FOR_APPS).concat(KEYS_LEFT_OUT, Object.keys(DOM_CODE_TO_EVDEV))
  const mapped = Object.fromEntries(codes.map((code) => [code, mapKeyboardCodeToEvdev(code)]))
  const leftOut = Object.fromEntries(KEYS_LEFT_OUT.map((code) => [code, null]))
  expect(mapped).toEqual({ ...KEYS_FOR_APPS, ...leftOut })
})

test('every key that apps get has a symbol in their keymap', () => {
  const reader = new XkbReader(xkbKeymap(new KeyboardLayout()))
  for (const [code, evdev] of Object.entries(KEYS_FOR_APPS)) {
    expect({ code, symbol: reader.symbol(evdev, NO_MODIFIERS) }).not.toEqual({
      code,
      symbol: 'NoSymbol',
    })
  }
})

test.each([true, false])('a keymap names only symbols that exist, with Num Lock: %p', (numLock) => {
  const { symbols } = new XkbReader(xkbKeymap(new KeyboardLayout(numLock)))
  expect(Array.from(symbols).filter((name) => !isKeysymName(name))).toEqual([])
  expect(isKeysymName('PrintScreen')).toBe(false)
})
