import { describe, expect, test } from 'bun:test'
import { xkbKeymap } from '../../../src/compositor/xkb-keymap'
import { isCharacter, LayoutGroup, XkbModBit } from '../../../src/wm'
import {
  ARABIC,
  DVORAK,
  FRENCH,
  FRENCH_MAC,
  GERMAN,
  GREEK,
  HEBREW,
  keyEvent,
  KEYBOARDS,
  keyOf,
  KEYPAD,
  keypadKeyOf,
  keysOf,
  namesLetter,
  rightAltOf,
  RUSSIAN,
  shortcutKeyboardOf,
  shortcutKeysOf,
  SWISS,
  System,
  US,
  US_LETTER_KEYS,
  type Held,
  type Keyboard,
  type SystemValue,
} from '../wm/keyboards'
import { createRandom } from './seeded-random'
import { Typist } from './typist'

const DEAD_KEY = 'Dead'
const SEEDS = 60
const PRESSES = 400

describe('an app gets what the user typed', () => {
  const cases: readonly [Keyboard, SystemValue, string, Held, string][] = [
    [FRENCH_MAC, System.Mac, 'Minus', { shift: true, third: true }, ']'],
    [FRENCH_MAC, System.Mac, 'KeyQ', {}, 'a'],
    [FRENCH, System.Linux, 'KeyQ', {}, 'a'],
    [FRENCH, System.Windows, 'Digit1', { caps: true }, '1'],
    [FRENCH, System.Linux, 'IntlBackslash', {}, '<'],
    [GERMAN, System.Linux, 'KeyQ', { third: true }, '@'],
    [GERMAN, System.Windows, 'Minus', { third: true }, '\\'],
    [GERMAN, System.Linux, 'KeyE', { third: true }, '€'],
    [SWISS, System.Linux, 'BracketLeft', { shift: true }, 'è'],
    [DVORAK, System.Linux, 'KeyS', {}, 'o'],
    [HEBREW, System.Linux, 'KeyA', {}, 'ש'],
    [US, System.Mac, 'KeyA', { shift: true, caps: true }, 'A'],
  ]
  for (const [keyboard, system, code, held, character] of cases) {
    test(`${character} on a ${keyboard.name} keyboard on ${system}`, () => {
      expect(new Typist(keyboard, system).type(code, held)?.got).toBe(character)
    })
  }

  test('with the third level held, and neither Control nor Alt', () => {
    const { tracker } = new Typist(GERMAN, System.Windows)
    // Windows presses Control before it presses AltGr.
    tracker.onKeyDown(keyEvent(System.Windows, 'ControlLeft', 'Control', { ctrl: true }))
    tracker.onKeyDown(keyEvent(System.Windows, 'AltRight', 'AltGraph', { third: true }))
    const press = tracker.onKeyDown(keyEvent(System.Windows, 'KeyQ', '@', { third: true }))
    expect(press?.masks.depressed).toBe(XkbModBit.Mod5)
  })

  test('with Option on a Mac as Alt, unless it types', () => {
    const typist = new Typist(FRENCH_MAC, System.Mac)
    expect(typist.type('Digit5', { third: true })?.masks.depressed).toBe(XkbModBit.Mod5)
    const alt = typist.type('KeyQ', { third: true })
    expect(alt?.masks.depressed).toBe(XkbModBit.Mod1)
    typist.takesText = true
    const text = typist.type('KeyQ', { third: true })
    expect(text).toMatchObject({ got: 'æ', masks: { depressed: XkbModBit.Mod5 } })
  })

  test('and nothing for a dead key, whose accent the browser does not name', () => {
    const typist = new Typist(FRENCH, System.Linux)
    expect(typist.press('BracketLeft', DEAD_KEY).got).toBeNull()
  })
})

describe('a shortcut', () => {
  const CTRL: Held = { ctrl: true }

  const SHORTCUTS: readonly Held[] = [
    CTRL,
    { ctrl: true, shift: true },
    { alt: true },
    { alt: true, shift: true },
    { meta: true },
    { meta: true, shift: true },
  ]

  function typeEveryKey(typist: Typist): void {
    for (const code of keysOf(typist.keyboard)) {
      for (const held of [{}, { shift: true }]) typist.type(code, held)
    }
  }

  const users = [HEBREW, RUSSIAN, GREEK, ARABIC, FRENCH, DVORAK].flatMap((keyboard) =>
    Object.values(System).map((system) => ({ keyboard, system })),
  )
  for (const { keyboard, system } of users) {
    const letters = shortcutKeysOf(keyboard)
    const shortcutsWith = (codes: readonly string[]) =>
      codes.flatMap((code) => SHORTCUTS.map((held) => ({ code, held })))
    const expectCharacter = (typist: Typist, code: string, held: Held) => {
      const got = typist.shortcut(code, held)
      const wanted = keyOf(shortcutKeyboardOf(keyboard), system, code, held)
      expect({ code, held, got }).toEqual({ code, held, got: wanted })
    }

    test(`has the letter of each key on a ${keyboard.name} keyboard on ${system}`, () => {
      const telling = shortcutsWith(letters).filter(({ code, held }) =>
        namesLetter(keyboard, system, code, held),
      )
      expect(telling.length).toBeGreaterThan(letters.length * 4)
      for (const { code, held } of telling) {
        expectCharacter(new Typist(keyboard, system), code, held)
      }
    })

    test(`has it on ${system} after the ${keyboard.name} keys were typed`, () => {
      const typist = new Typist(keyboard, system)
      typeEveryKey(typist)
      const { keymaps } = typist
      const codes = Array.from(new Set(US_LETTER_KEYS.concat(letters)))
      for (const { code, held } of shortcutsWith(codes)) expectCharacter(typist, code, held)
      expect(typist.keymaps).toBe(keymaps)
    })
  }

  test('has the letter that the browser has for a key with a sign', () => {
    expect(new Typist(HEBREW, System.Linux).shortcut('KeyQ', CTRL)).toBe('q')
    expect(new Typist(DVORAK, System.Linux).shortcut('KeyQ', CTRL)).toBe("'")
  })

  test('has the sign if the browser names that, until a letter shows the script', () => {
    const typist = new Typist(GREEK, System.Linux)
    expect(typist.shortcut('KeyQ', CTRL)).toBe(';')
    expect(typist.shortcut('KeyW', CTRL)).toBe('w')
    expect(typist.shortcut('KeyQ', CTRL)).toBe('q')
    typist.keyboard = DVORAK
    typist.type('KeyA')
    expect(typist.shortcut('KeyQ', CTRL)).toBe("'")
  })

  test('has a sign where a US keyboard has no letter either', () => {
    const typist = new Typist(RUSSIAN, System.Linux)
    typeEveryKey(typist)
    expect(typist.shortcut('Slash', CTRL)).toBe('.')
    expect(typist.shortcut('Semicolon', CTRL)).toBe(';')
  })

  test('has the digit that Shift gives, also where the key was never typed', () => {
    const typist = new Typist(FRENCH, System.Linux)
    expect(typist.shortcut('Digit1', { ctrl: true, shift: true })).toBe('1')
  })

  test('has what AltGr gives, and not the letter that the browser has for the key', () => {
    const typist = new Typist(GERMAN, System.Linux)
    expect(typist.press('KeyQ', '@', { ctrl: true, third: true }).got).toBe('@')
  })

  test('has the Latin letter of the key on a layout without any', () => {
    const typist = new Typist(HEBREW, System.Linux)
    typist.type('KeyC')
    const keymaps = typist.keymaps
    const { got, masks } = typist.press('KeyC', 'ב', CTRL)
    expect(got).toBe('c')
    expect(masks).toMatchObject({ depressed: XkbModBit.Control, group: LayoutGroup.Us })
    expect(typist.type('KeyC')?.got).toBe('ב')
    expect(typist.keymaps).toBe(keymaps)
  })

  test('with Option on a Mac has nothing to learn from what Option makes of the key', () => {
    const typist = new Typist(FRENCH_MAC, System.Mac)
    typist.type('KeyQ')
    const keymaps = typist.keymaps
    expect(typist.press('KeyQ', 'æ', { third: true }).got).toBe('a')
    expect(typist.press('KeyQ', 'æ', { third: true, meta: true }).got).toBe('a')
    expect(typist.keymaps).toBe(keymaps)
  })

  test('has no new character when the browser leaves Shift out of it', () => {
    const typist = new Typist(US, System.Mac)
    typist.press('KeyV', 'v', { meta: true, shift: true })
    typist.press('Digit1', '1', { meta: true, shift: true })
    expect(typist.keymaps).toBe(0)
  })
})

describe('the keymap', () => {
  test('never changes for a US keyboard', () => {
    const typist = new Typist(US, System.Linux)
    for (const code of keysOf(US)) {
      for (const held of [{}, { shift: true }, { caps: true }, { shift: true, caps: true }]) {
        typist.type(code, held)
      }
    }
    for (const key of ['Enter', 'F5', 'ArrowUp']) typist.press(key, key)
    expect(typist.keymaps).toBe(0)
  })

  test('has the layout before the last one too, for a user who goes back and forth', () => {
    const typist = new Typist(HEBREW, System.Linux)
    const codes = ['KeyA', 'KeyS', 'KeyC', 'KeyV']
    for (const code of codes) typist.type(code)
    const keymaps = typist.keymaps
    for (const keyboard of [US, HEBREW, US, HEBREW]) {
      typist.keyboard = keyboard
      for (const code of codes) typist.type(code)
    }
    expect(typist.keymaps).toBe(keymaps)
  })

  test('has the capital of a letter that was typed', () => {
    const typist = new Typist(DVORAK, System.Linux)
    typist.type('KeyS')
    const keymaps = typist.keymaps
    expect(typist.type('KeyS', { shift: true })?.got).toBe('O')
    expect(typist.type('KeyS', { caps: true })?.got).toBe('O')
    expect(typist.keymaps).toBe(keymaps)
  })

  test('keeps what was typed when it guesses the rest of a key', () => {
    const typist = new Typist(FRENCH_MAC, System.Mac)
    const states: readonly Held[] = [
      { shift: true },
      {},
      { caps: true },
      { shift: true, caps: true },
    ]
    for (const held of states) typist.type('KeyQ', held)
    const keymaps = typist.keymaps
    for (const held of states) typist.type('KeyQ', held)
    expect(typist.keymaps).toBe(keymaps)

    // The US layout has this one right before anything is known of the key.
    const french = new Typist(FRENCH, System.Linux)
    french.type('Digit1', { caps: true })
    french.type('Digit1')
    const learned = french.keymaps
    french.type('Digit1', { caps: true })
    expect(french.keymaps).toBe(learned)
  })

  test('has both cases of the new letter after the user changes the layout', () => {
    const typist = new Typist(FRENCH, System.Linux)
    for (const held of [{}, { shift: true }]) typist.type('KeyZ', held)
    typist.keyboard = GERMAN
    typist.type('KeyZ')
    const keymaps = typist.keymaps
    expect(typist.type('KeyZ', { shift: true })?.got).toBe('Y')
    expect(typist.keymaps).toBe(keymaps)
  })

  test('gives a key only the modifiers that change it, so that apps see the others', () => {
    const keymap = xkbKeymap(new Typist(US, System.Linux).tracker.layout)
    const symbols = (name: string) => keymap.match(new RegExp(`key <${name}> .* symbols.*`))?.[0]
    expect(symbols('SPCE')).toContain('=[U0020]')
    expect(symbols('AE01')).toContain('=[U0031, U0021]')
    expect(symbols('AD01')).toContain('=[U0071, U0051, U0051, U0071]')
  })

  test('keeps the layout when a letter comes with an accent', () => {
    const typist = new Typist(FRENCH, System.Linux)
    typist.typeAll(keysOf(FRENCH), [{}, { shift: true }])
    const { keymaps } = typist
    typist.press('BracketLeft', DEAD_KEY)
    expect(typist.press('KeyE', 'ê').got).toBe('ê')
    typist.typeAll(keysOf(FRENCH), [{}, { shift: true }])
    // Only for the accented letter. The US layout has the key without the accent.
    expect(typist.keymaps).toBe(keymaps + 1)
  })

  test('settles once every key was pressed', () => {
    for (const keyboard of KEYBOARDS) {
      const typist = new Typist(keyboard, keyboard.systems[0]!)
      const typeAll = () => {
        for (const code of keysOf(keyboard)) {
          for (const held of [{}, { shift: true }, { third: true }, { caps: true }]) {
            typist.type(code, held)
          }
        }
      }
      typeAll()
      // What follows an accent says little of its key, and may have been guessed over.
      typeAll()
      const keymaps = typist.keymaps
      typeAll()
      expect(typist.keymaps).toBe(keymaps)
    }
  })
})

describe('random typists', () => {
  const isLetter = (key: string) => /^\p{L}$/u.test(key)

  for (let seed = 1; seed <= SEEDS; seed++) {
    test(`seed ${seed}`, () => {
      const random = createRandom(seed)
      const system = random.pick(Object.values(System))
      const keyboards = KEYBOARDS.filter(({ systems }) => systems.includes(system))
      const typist = new Typist(random.pick(keyboards), system)
      // Whether a letter has shown which layout it is, and whether an accent may hide that.
      let isKnown = false
      let hasAccent = false
      for (let count = 0; count < PRESSES; count++) {
        if (random.chance(0.03)) {
          typist.keyboard = random.pick(keyboards)
          isKnown = false
        }
        if (random.chance(0.03)) typist.takesText = !typist.takesText
        const { name } = typist.keyboard
        if (system !== System.Mac && random.chance(0.05)) {
          const { modifiers } = typist.pressWithRightAlt(random.pick(US_LETTER_KEYS))
          const bit = rightAltOf(typist.keyboard) === 'Alt' ? XkbModBit.Mod1 : XkbModBit.Mod5
          const what = { seed, count, name, system }
          expect({ ...what, modifiers }).toEqual({ ...what, modifiers: [bit, bit, bit] })
          hasAccent = false
        }
        if (isKnown && random.chance(0.1)) {
          const code = random.pick(US_LETTER_KEYS)
          const held = { ctrl: true, shift: random.chance(0.3) }
          const want = keyOf(shortcutKeyboardOf(typist.keyboard), system, code, held)
          const what = { seed, count, name, system, code, held }
          expect({ ...what, got: typist.shortcut(code, held) }).toEqual({ ...what, got: want })
          hasAccent = false
        }
        const held = {
          shift: random.chance(0.3),
          third: random.chance(0.2),
          caps: random.chance(0.2),
          numLock: random.chance(0.5),
        }
        if (random.chance(0.1)) {
          const code = random.pick(Object.keys(KEYPAD))
          const key = keypadKeyOf(typist.keyboard, system, code, held)
          const { got } = typist.typeOnKeypad(code, held)
          const what = { seed, count, keyboard: typist.keyboard.name, system, code, held }
          expect({ ...what, got }).toEqual({ ...what, got: isCharacter(key) ? key : null })
          continue
        }
        const code = random.pick(keysOf(typist.keyboard))
        const key = keyOf(typist.keyboard, system, code, held)
        const { keymaps } = typist
        const typed = typist.type(code, held)
        if (!typed || key === null) continue
        const isPlain = !held.shift && !held.third && !held.caps
        isKnown ||= isPlain && !hasAccent && isLetter(key)
        hasAccent = key === DEAD_KEY
        const what = { seed, count, name, system, code, held }
        // Option with a character that is not ASCII is Alt with that key, outside a text field.
        if (typed.masks.depressed & XkbModBit.Mod1) {
          const letter = keyOf(typist.keyboard, system, code, {}) ?? ''
          const isNamed = /^[a-z]$/.test(letter)
          const got = isNamed ? typed.got?.toLowerCase() : typist.keymaps
          expect({ ...what, got }).toEqual({ ...what, got: isNamed ? letter : keymaps })
          continue
        }
        expect({ ...what, got: typed.got }).toEqual({ ...what, got: key === DEAD_KEY ? null : key })
      }
    })
  }
})
