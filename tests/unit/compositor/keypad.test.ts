import { describe, expect, test } from 'bun:test'
import { isCharacter, XkbModBit } from '../../../src/wm'
import {
  GERMAN,
  GREEK,
  GREEK_ALTGR,
  KEYPAD,
  keypadKeyOf,
  System,
  US,
  type Held,
  type SystemValue,
} from '../wm/keyboards'
import { Typist } from './typist'

const NUM_LOCK: Held = { numLock: true }
const SHIFT: Held = { shift: true }
const STATES: readonly Held[] = [{}, NUM_LOCK, SHIFT, { ...NUM_LOCK, ...SHIFT }]

describe.each(Object.values(System))('the keypad on %s', (system) => {
  test.each(STATES)('gives apps what the browser reported with %j', (held) => {
    const typist = new Typist(US, system)
    const keys = Object.keys(KEYPAD).map((code) => [code, keypadKeyOf(US, system, code, held)])
    const want = keys.map(([code, key]) => {
      const { types, unlocked } = KEYPAD[code!]!
      return [code, isCharacter(key!) ? types : unlocked![1]]
    })
    const got = keys.map(([code]) => {
      const press = typist.typeOnKeypad(code!, held)
      return [code, press.got ?? press.symbol]
    })
    expect(got).toEqual(want)
    // Only on Linux Shift types without Num Lock, so elsewhere one press shows that it does not.
    const isNews = system === System.Windows && held === SHIFT
    expect(typist.keymaps).toBe(isNews ? 1 : 0)
  })

  const OTHERS = [
    { code: 'ShiftLeft', key: 'Shift' },
    { code: 'KeyA', key: 'a' },
    { code: 'Numpad2', key: '2' },
    { code: 'NumpadAdd', key: '+' },
  ]
  test.each(OTHERS)('keeps Num Lock as it is while $code goes down and up', ({ code, key }) => {
    const typist = new Typist(US, system)
    const held = system === System.Mac ? {} : NUM_LOCK
    const isOn = held === NUM_LOCK
    const { symbols, numLock } = typist.holdOnKeypad('Numpad1', [code, key], held)
    expect(numLock).toEqual([isOn, isOn, isOn, isOn])
    // Shift turns Num Lock around for a key that is held too, as on any Linux desktop.
    const isTurned = isOn && code === 'ShiftLeft'
    expect(symbols).toEqual(['KP_1', isTurned ? 'KP_End' : 'KP_1', 'KP_1', 'KP_1'])
    expect(typist.keymaps).toBe(0)
  })
})

describe('the keypad', () => {
  test('types digits with Num Lock on only, outside a Mac', () => {
    const symbols = (system: SystemValue, held: Held) =>
      new Typist(US, system).typeOnKeypad('Numpad1', held).symbol
    expect(symbols(System.Linux, NUM_LOCK)).toBe('KP_1')
    expect(symbols(System.Linux, {})).toBe('KP_End')
    expect(symbols(System.Windows, NUM_LOCK)).toBe('KP_1')
    expect(symbols(System.Windows, {})).toBe('KP_End')
    expect(symbols(System.Mac, {})).toBe('KP_1')
  })

  test('lets apps select text with Shift and its arrows where Shift does not type', () => {
    const used = (system: SystemValue, held: Held) =>
      new Typist(US, system).typeOnKeypad('Numpad4', held).used & XkbModBit.Shift
    expect(used(System.Windows, SHIFT)).toBe(0)
    expect(used(System.Windows, { ...NUM_LOCK, ...SHIFT })).toBe(XkbModBit.Shift)
    expect(used(System.Linux, SHIFT)).toBe(XkbModBit.Shift)
    expect(used(System.Mac, SHIFT)).toBe(0)
  })

  test('learns once that a system types digits without Num Lock', () => {
    const typist = new Typist(US, System.Linux)
    const digits = () => [{}, SHIFT].map((held) => typist.press('Numpad1', '1', held).symbol)
    expect(digits()).toEqual(['KP_1', 'KP_1'])
    expect(digits()).toEqual(['KP_1', 'KP_1'])
    expect(typist.keymaps).toBe(1)
  })

  test('has the decimal comma of the layout after one keymap', () => {
    const typist = new Typist(GERMAN, System.Linux)
    const presses = ['NumpadDecimal', 'NumpadDecimal', 'Numpad1']
    expect(presses.map((code) => typist.typeOnKeypad(code, NUM_LOCK).got)).toEqual([',', ',', '1'])
    expect(typist.keymaps).toBe(1)
    expect(typist.typeOnKeypad('NumpadDecimal').symbol).toBe('KP_Delete')
  })

  const greek = [
    { keyboard: GREEK, rightAlt: XkbModBit.Mod1, euro: undefined },
    { keyboard: GREEK_ALTGR, rightAlt: XkbModBit.Mod5, euro: '€' },
  ]
  for (const { keyboard, rightAlt, euro } of greek) {
    test(`changes nothing else on a ${keyboard.name} keyboard, also with AltGr if it has that`, () => {
      const typist = new Typist(keyboard, System.Linux)
      const held = { ...NUM_LOCK, third: true }
      expect(typist.type('KeyA')?.got).toBe('α')
      expect(typist.pressWithRightAlt('KeyE').modifiers).toEqual([rightAlt, rightAlt, rightAlt])
      const { keymaps } = typist
      expect(typist.typeOnKeypad('Numpad1', held).got).toBe('1')
      // The browser has only the sign of this key, and no letter.
      expect(typist.shortcut('KeyQ', { ctrl: true })).toBe('q')
      expect(typist.type('KeyE', { third: true })?.got).toBe(euro)
      expect(typist.pressWithRightAlt('KeyE').modifiers).toEqual([rightAlt, rightAlt, rightAlt])
      expect(typist.keymaps).toBe(keymaps)
    })
  }

  test('leaves Num Lock alone for every other key', () => {
    const typist = new Typist(US, System.Linux)
    expect(typist.type('KeyA', NUM_LOCK)?.masks.locked).toBe(XkbModBit.Mod2)
    expect(typist.typeOnKeypad('NumpadAdd', NUM_LOCK).masks.locked).toBe(XkbModBit.Mod2)
    expect(typist.typeOnKeypad('NumpadAdd').masks.locked).toBe(0)
  })
})
