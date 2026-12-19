/** The same four presses on each layout, with the bytes the guest should read. */
const states = [
  { modifierCapsLock: false, shiftKey: false, name: 'plain' },
  { modifierCapsLock: true, shiftKey: false, name: 'Caps Lock' },
  { modifierCapsLock: false, shiftKey: true, name: 'Shift' },
  { modifierCapsLock: true, shiftKey: true, name: 'Caps Lock + Shift' },
] as const

type Bytes = readonly [string, string, string, string]

function letters(
  layout: string,
  code: string,
  letter: string,
  legacy: Bytes,
  kitty: Bytes,
  alternate: Bytes,
) {
  const upper = letter.toUpperCase()
  return states.map(({ modifierCapsLock, shiftKey, name }, index) => ({
    label: `${layout} Ctrl+${upper} (${name})`,
    press: {
      key: modifierCapsLock !== shiftKey ? upper : letter,
      code,
      keyCode: upper.charCodeAt(0),
      modifierCapsLock,
      shiftKey,
    },
    legacy: legacy[index]!,
    kitty: kitty[index]!,
    alternate: alternate[index]!,
  }))
}

const legacyA: Bytes = ['\x01', '\x01', '\x1b[97;6u', '\x01']
const legacyC: Bytes = ['\x03', '\x03', '\x1b[99;6u', '\x03']
const kittyA: Bytes = ['\x1b[97;5u', '\x1b[97;69u', '\x1b[97;6u', '\x1b[97;70u']
const kittyC: Bytes = ['\x1b[99;5u', '\x1b[99;69u', '\x1b[99;6u', '\x1b[99;70u']

export const ctrlLetters = letters('Dvorak', 'KeyI', 'c', legacyC, kittyC, [
  '\x1b[99::105;5u',
  '\x1b[99::105;69u',
  '\x1b[99:67:105;6u',
  '\x1b[99::105;70u',
]).concat(
  letters('AZERTY', 'KeyQ', 'a', legacyA, kittyA, [
    '\x1b[97::113;5u',
    '\x1b[97::113;69u',
    '\x1b[97:65:113;6u',
    '\x1b[97::113;70u',
  ]),
  letters('US', 'KeyA', 'a', legacyA, kittyA, [
    '\x1b[97;5u',
    '\x1b[97;69u',
    '\x1b[97:65;6u',
    '\x1b[97;70u',
  ]),
  letters('US', 'KeyC', 'c', legacyC, kittyC, [
    '\x1b[99;5u',
    '\x1b[99;69u',
    '\x1b[99:67;6u',
    '\x1b[99;70u',
  ]),
)
