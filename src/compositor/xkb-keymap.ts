import {
  DOM_CODE_TO_EVDEV,
  KEY_LEVELS,
  KeyLevel,
  LayoutGroup,
  type KeyboardLayout,
  type KeyCharacters,
} from '../wm'

/** XKB numbers keys from here, above the evdev codes that `wl_keyboard.key` has. */
const XKB_KEYCODE_OFFSET = 8
/** The third level needs a key that holds it, also where the keyboard has none. */
const THIRD_LEVEL_KEYCODE = 92

/** The XKB names of the keys that type characters, by `KeyboardEvent.code`. */
const CHARACTER_KEY_NAMES: Readonly<Record<string, string>> = {
  Digit1: 'AE01',
  Digit2: 'AE02',
  Digit3: 'AE03',
  Digit4: 'AE04',
  Digit5: 'AE05',
  Digit6: 'AE06',
  Digit7: 'AE07',
  Digit8: 'AE08',
  Digit9: 'AE09',
  Digit0: 'AE10',
  Minus: 'AE11',
  Equal: 'AE12',
  KeyQ: 'AD01',
  KeyW: 'AD02',
  KeyE: 'AD03',
  KeyR: 'AD04',
  KeyT: 'AD05',
  KeyY: 'AD06',
  KeyU: 'AD07',
  KeyI: 'AD08',
  KeyO: 'AD09',
  KeyP: 'AD10',
  BracketLeft: 'AD11',
  BracketRight: 'AD12',
  KeyA: 'AC01',
  KeyS: 'AC02',
  KeyD: 'AC03',
  KeyF: 'AC04',
  KeyG: 'AC05',
  KeyH: 'AC06',
  KeyJ: 'AC07',
  KeyK: 'AC08',
  KeyL: 'AC09',
  Semicolon: 'AC10',
  Quote: 'AC11',
  Backquote: 'TLDE',
  Backslash: 'BKSL',
  IntlBackslash: 'LSGT',
  KeyZ: 'AB01',
  KeyX: 'AB02',
  KeyC: 'AB03',
  KeyV: 'AB04',
  KeyB: 'AB05',
  KeyN: 'AB06',
  KeyM: 'AB07',
  Comma: 'AB08',
  Period: 'AB09',
  Slash: 'AB10',
  IntlRo: 'AB11',
  IntlYen: 'AE13',
  Space: 'SPCE',
}

/** The XKB name of every other key, and the symbols it has in any layout. */
const OTHER_KEYS: Readonly<Record<string, readonly [name: string, symbols: string]>> = {
  Escape: ['ESC', 'Escape'],
  Backspace: ['BKSP', 'BackSpace'],
  Tab: ['TAB', 'Tab, ISO_Left_Tab'],
  Enter: ['RTRN', 'Return'],
  ControlLeft: ['LCTL', 'Control_L'],
  ShiftLeft: ['LFSH', 'Shift_L'],
  ShiftRight: ['RTSH', 'Shift_R'],
  NumpadMultiply: ['KPMU', 'KP_Multiply'],
  AltLeft: ['LALT', 'Alt_L'],
  CapsLock: ['CAPS', 'Caps_Lock'],
  F1: ['FK01', 'F1'],
  F2: ['FK02', 'F2'],
  F3: ['FK03', 'F3'],
  F4: ['FK04', 'F4'],
  F5: ['FK05', 'F5'],
  F6: ['FK06', 'F6'],
  F7: ['FK07', 'F7'],
  F8: ['FK08', 'F8'],
  F9: ['FK09', 'F9'],
  F10: ['FK10', 'F10'],
  NumLock: ['NMLK', 'Num_Lock'],
  ScrollLock: ['SCLK', 'Scroll_Lock'],
  F11: ['FK11', 'F11'],
  F12: ['FK12', 'F12'],
  NumpadEnter: ['KPEN', 'KP_Enter'],
  ControlRight: ['RCTL', 'Control_R'],
  NumpadDivide: ['KPDV', 'KP_Divide'],
  Home: ['HOME', 'Home'],
  ArrowUp: ['UP', 'Up'],
  PageUp: ['PGUP', 'Prior'],
  ArrowLeft: ['LEFT', 'Left'],
  ArrowRight: ['RGHT', 'Right'],
  End: ['END', 'End'],
  ArrowDown: ['DOWN', 'Down'],
  PageDown: ['PGDN', 'Next'],
  Insert: ['INS', 'Insert'],
  Delete: ['DELE', 'Delete'],
  MetaLeft: ['LWIN', 'Super_L'],
  MetaRight: ['RWIN', 'Super_R'],
}
const RIGHT_ALT = 'AltRight'
const RIGHT_ALT_NAME = 'RALT'

/** The modifier of each bit of a level. */
const LEVEL_MODIFIERS = [
  [KeyLevel.Shift, 'Shift'],
  [KeyLevel.Third, 'LevelThree'],
  [KeyLevel.Caps, 'Lock'],
] as const
const VIRTUAL_MODIFIERS = 'virtual_modifiers NumLock,Alt,Super,LevelThree;'

/** The numbers below 8 that have no bits but these, which are the levels that such keys have. */
function levelsWithin(bits: number): readonly number[] {
  return Array.from({ length: KEY_LEVELS }, (_, level) => level).filter(
    (level) => (level & ~bits) === 0,
  )
}

function modifierNames(level: number): string {
  const names = LEVEL_MODIFIERS.flatMap(([bit, name]) => (level & bit ? [name] : []))
  return names.join('+') || 'none'
}

const typeName = (bits: number) => `CHARACTERS_${bits}`

/** A key type for each set of modifiers, so that a key uses up only those that change it. */
function keyType(bits: number): string {
  const maps = levelsWithin(bits).map(
    (level, index) => `map[${modifierNames(level)}] = Level${index + 1};`,
  )
  return `type "${typeName(bits)}" { modifiers = ${modifierNames(bits)}; ${maps.join(' ')} };`
}

/**
 * The bits of a level that the key's type has to name: those that change what it types. libxkbcommon
 * gives capitals for a letter whose type leaves Caps Lock out, so every letter names that one.
 */
function usedBits(characters: KeyCharacters): number {
  const hasLetter = characters.some(
    (character) => character !== null && character !== character.toUpperCase(),
  )
  return LEVEL_MODIFIERS.reduce(
    (used, [bit]) => {
      const changes = characters.some((character, level) => character !== characters[level ^ bit])
      return changes ? used | bit : used
    },
    hasLetter ? KeyLevel.Caps : 0,
  )
}

function symbolOf(character: string | null): string {
  if (character === null) return 'NoSymbol'
  return `U${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`
}

function groupText(characters: KeyCharacters, group: number): string {
  const bits = usedBits(characters)
  const symbols = levelsWithin(bits).map((level) => symbolOf(characters[level]!))
  return `type[Group${group}]="${typeName(bits)}", symbols[Group${group}]=[${symbols.join(', ')}]`
}

/** A key with one group types the same in both. */
function characterKey(layout: KeyboardLayout, code: string, name: string): string {
  const typed = layout.characters(code, LayoutGroup.Typed)!
  const us = layout.characters(code, LayoutGroup.Us)!
  const isSame = typed.every((character, level) => character === us[level])
  const groups = (isSame ? [us] : [typed, us]).map((characters, index) =>
    groupText(characters, index + 1),
  )
  return `key <${name}> { ${groups.join(', ')} };`
}

const KEYCODES = Object.entries(CHARACTER_KEY_NAMES)
  .concat(
    Object.entries(OTHER_KEYS).map(([code, [name]]) => [code, name]),
    [[RIGHT_ALT, RIGHT_ALT_NAME]],
  )
  .map(([code, name]) => `<${name}> = ${DOM_CODE_TO_EVDEV[code]! + XKB_KEYCODE_OFFSET};`)

const HEADER = `xkb_keycodes "evdev" {
minimum = 8;
maximum = 255;
${KEYCODES.join('\n')}
<LVL3> = ${THIRD_LEVEL_KEYCODE};
};
xkb_types "waffle" {
${VIRTUAL_MODIFIERS}
type "ONE_LEVEL" { modifiers = none; };
type "TWO_LEVEL" { modifiers = Shift; map[Shift] = Level2; };
${levelsWithin(KEY_LEVELS - 1)
  .map(keyType)
  .join('\n')}
};
xkb_compatibility "waffle" {
${VIRTUAL_MODIFIERS}
interpret.useModMapMods = AnyLevel;
interpret Shift_L+AnyOf(all) { action = SetMods(modifiers=Shift); };
interpret Shift_R+AnyOf(all) { action = SetMods(modifiers=Shift); };
interpret Caps_Lock+AnyOf(all) { action = LockMods(modifiers=Lock); };
interpret Control_L+AnyOf(all) { action = SetMods(modifiers=Control); };
interpret Control_R+AnyOf(all) { action = SetMods(modifiers=Control); };
interpret Alt_L+AnyOf(all) { virtualModifier = Alt; action = SetMods(modifiers=Alt); };
interpret Alt_R+AnyOf(all) { virtualModifier = Alt; action = SetMods(modifiers=Alt); };
interpret Num_Lock+AnyOf(all) { virtualModifier = NumLock; action = LockMods(modifiers=NumLock); };
interpret Super_L+AnyOf(all) { virtualModifier = Super; action = SetMods(modifiers=Super); };
interpret Super_R+AnyOf(all) { virtualModifier = Super; action = SetMods(modifiers=Super); };
interpret ISO_Level3_Shift+AnyOf(all) { virtualModifier = LevelThree; action = SetMods(modifiers=LevelThree); };
};`

const OTHER_KEY_SYMBOLS = Object.values(OTHER_KEYS).map(
  ([name, symbols]) => `key <${name}> { [ ${symbols} ] };`,
)

/** The keymap that `wl_keyboard` gives to apps. Its groups are those of `LayoutGroup`. */
export function xkbKeymap(layout: KeyboardLayout): string {
  const characterKeys = Object.entries(CHARACTER_KEY_NAMES).map(([code, name]) =>
    characterKey(layout, code, name),
  )
  const [rightAlt, altKeys, thirdLevelKeys] = layout.hasThirdLevelKey
    ? ['ISO_Level3_Shift', '<LALT>', `<LVL3>, <${RIGHT_ALT_NAME}>`]
    : ['Alt_R', `<LALT>, <${RIGHT_ALT_NAME}>`, '<LVL3>']
  return `xkb_keymap {
${HEADER}
xkb_symbols "waffle" {
name[Group1] = "Typed";
name[Group2] = "English (US)";
${characterKeys.concat(OTHER_KEY_SYMBOLS).join('\n')}
key <${RIGHT_ALT_NAME}> { [ ${rightAlt} ] };
key <LVL3> { [ ISO_Level3_Shift ] };
modifier_map Shift { <LFSH>, <RTSH> };
modifier_map Lock { <CAPS> };
modifier_map Control { <LCTL>, <RCTL> };
modifier_map Mod1 { ${altKeys} };
modifier_map Mod2 { <NMLK> };
modifier_map Mod4 { <LWIN>, <RWIN> };
modifier_map Mod5 { ${thirdLevelKeys} };
};
};
`
}

/** The same as `wl_keyboard.keymap` has it: UTF-8 that ends with a zero byte. */
export function xkbKeymapBytes(layout: KeyboardLayout): Uint8Array {
  return new TextEncoder().encode(`${xkbKeymap(layout)}\0`)
}
