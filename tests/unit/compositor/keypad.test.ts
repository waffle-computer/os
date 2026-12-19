import { describe, expect, test } from 'bun:test'
import { isCharacter, XkbModBit } from '../../../src/wm'
import {
  GERMAN,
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

  test('has the decimal comma of the layout after one keymap', () => {
    const typist = new Typist(GERMAN, System.Linux)
    const presses = ['NumpadDecimal', 'NumpadDecimal', 'Numpad1']
    expect(presses.map((code) => typist.typeOnKeypad(code, NUM_LOCK).got)).toEqual([',', ',', '1'])
    expect(typist.keymaps).toBe(1)
    expect(typist.typeOnKeypad('NumpadDecimal').symbol).toBe('KP_Delete')
  })

  test('leaves Num Lock alone for every other key', () => {
    const typist = new Typist(US, System.Linux)
    expect(typist.type('KeyA', NUM_LOCK)?.masks.locked).toBe(XkbModBit.Mod2)
    expect(typist.typeOnKeypad('NumpadAdd', NUM_LOCK).masks.locked).toBe(XkbModBit.Mod2)
    expect(typist.typeOnKeypad('NumpadAdd').masks.locked).toBe(0)
  })
})
