import { describe, expect, test } from 'bun:test'
import { XkbModBit } from '../../../src/wm'
import {
  ARABIC,
  DVORAK,
  FRENCH,
  GERMAN,
  GREEK,
  HEBREW,
  hasLatinLetters,
  keyOf,
  keysOf,
  namesLetter,
  rightAltOf,
  RUSSIAN,
  shortcutKeyboardOf,
  shortcutKeysOf,
  System,
  US,
  US_LETTER_KEYS,
  type Held,
  type Keyboard,
  type SystemValue,
} from '../wm/keyboards'
import { Typist } from './typist'

const LAYOUTS = [US, HEBREW, RUSSIAN, GREEK, ARABIC, FRENCH, GERMAN, DVORAK]
const PLAIN: Held = {}
const SHIFT: Held = { shift: true }
const CTRL: Held = { ctrl: true }
const CTRL_SHIFT: Held = { ctrl: true, shift: true }

interface Press {
  readonly code: string
  readonly held: Held
}

const pairs = LAYOUTS.flatMap((from) =>
  LAYOUTS.filter((to) => to !== from).map((to) => ({ from, to })),
)

/** The presses that by themselves tell the letters of a layout, the first few of each kind. */
function tellingPresses(keyboard: Keyboard, system: SystemValue): readonly Press[] {
  const isTelling = ({ code, held }: Press) => {
    const key = keyOf(keyboard, system, code, held) ?? ''
    if (!/^\p{L}$/u.test(key)) return false
    return !held.shift || key.toLowerCase() !== keyOf(US, system, code, PLAIN)
  }
  return [PLAIN, SHIFT, CTRL].flatMap((held) =>
    ['KeyA', 'KeyQ', 'KeyS', 'Period', 'KeyZ'].map((code) => ({ code, held })).filter(isTelling),
  )
}

/** Every key that has a letter here or on a US keyboard, with the shortcuts of both. */
function shortcutsOf(keyboard: Keyboard): readonly Press[] {
  const codes = new Set(US_LETTER_KEYS.concat(shortcutKeysOf(keyboard)))
  return Array.from(codes).flatMap((code) => [CTRL, CTRL_SHIFT].map((held) => ({ code, held })))
}

function expectShortcut(typist: Typist, system: SystemValue, { code, held }: Press): void {
  const wanted = keyOf(shortcutKeyboardOf(typist.keyboard), system, code, held)
  expect({ code, held, got: typist.shortcut(code, held) }).toEqual({ code, held, got: wanted })
}

function expectRightAlt(typist: Typist): void {
  const isAlt = rightAltOf(typist.keyboard) === 'Alt'
  const [symbol, bit] = isAlt ? ['Alt_R', XkbModBit.Mod1] : ['ISO_Level3_Shift', XkbModBit.Mod5]
  expect(typist.pressWithRightAlt('KeyQ')).toEqual({
    symbols: [symbol, symbol, symbol],
    modifiers: [bit, bit, bit],
  })
}

describe('after a change of the layout', () => {
  for (const system of [System.Linux, System.Mac]) {
    for (const { from, to } of pairs) {
      const name = `from ${from.name} to ${to.name} on ${system}`
      const startOn = (codes: readonly string[]) => {
        const typist = new Typist(from, system)
        if (system !== System.Mac) typist.pressWithRightAlt('KeyQ')
        typist.typeAll(codes, [PLAIN, SHIFT])
        typist.keyboard = to
        return typist
      }

      test(`apps get every character ${name}`, () => {
        const typist = startOn(keysOf(from))
        for (const code of keysOf(to)) {
          for (const held of [PLAIN, SHIFT]) {
            const key = keyOf(to, system, code, held)
            const got = key === null ? null : typist.type(code, held)!.got
            expect({ code, held, got }).toEqual({ code, held, got: key === 'Dead' ? null : key })
          }
        }
      })

      test(`one letter is enough for every shortcut ${name}`, () => {
        for (const known of [['KeyE'], keysOf(from)]) {
          for (const { code, held } of tellingPresses(to, system)) {
            const typist = startOn(known)
            if (held.ctrl) expectShortcut(typist, system, { code, held })
            else typist.type(code, held)
            for (const press of shortcutsOf(to)) expectShortcut(typist, system, press)
          }
        }
      })

      test(`a sign after that letter leaves the shortcuts as they are ${name}`, () => {
        const [letter] = tellingPresses(to, system)
        const known = keysOf(from).filter((code) => code !== letter!.code)
        const isSign = (code: string) => !/^\p{L}$/u.test(keyOf(to, system, code, PLAIN) ?? '')
        const onSigns = shortcutsOf(to).filter(({ code }) => isSign(code))
        for (const code of keysOf(to).filter(isSign)) {
          const typist = startOn(known)
          typist.type(letter!.code, PLAIN)
          typist.type(code, PLAIN)
          for (const press of onSigns) expectShortcut(typist, system, press)
        }
      })

      test(`the first press is right if its key was typed before, ${name}`, () => {
        // Nothing tells a sign from the same one on a layout without letters, see `namesLetter`.
        const isClear = ({ code, held }: Press) =>
          hasLatinLetters(to) || namesLetter(to, system, code, held)
        for (const press of shortcutsOf(to).filter(isClear)) {
          expectShortcut(startOn([press.code]), system, press)
        }
      })

      if (system === System.Mac) continue

      test(`the right Alt key is that of the new layout ${name}`, () => {
        expectRightAlt(startOn(keysOf(from)))
        const typist = startOn(keysOf(from))
        typist.typeAll(['KeyA', 'KeyS'], [PLAIN])
        expectRightAlt(typist)
        typist.keyboard = from
        expectRightAlt(typist)
      })
    }
  }
})
