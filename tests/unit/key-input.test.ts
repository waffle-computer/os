import { expect, test } from 'bun:test'
import { TerminalSession } from 'ghostty-webgpu/core'
import type { Terminal, TerminalInputHandler, TerminalKeyInput } from 'ghostty-webgpu'
import {
  isInterruptKey,
  isPasteShortcut,
  keyInput,
  macEdit,
  type KeyPress,
} from '../../src/terminal/key-input'
import { ctrlLetters } from '../ctrl-letters'
import { connectKeys } from '../../src/terminal/keys'

interface Press extends Partial<KeyPress> {
  readonly altGraph?: boolean
}

const press = ({ altGraph = false, ...rest }: Press): KeyPress => ({
  key: 'a',
  code: 'KeyA',
  keyCode: 0,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  isComposing: false,
  getModifierState: (key) => altGraph && key === 'AltGraph',
  ...rest,
})

const taken = (event: Press, apple = false) => keyInput(press(event), apple)
const interrupts = (event: Press) => isInterruptKey(taken(event)!)

const CTRL_V = { key: 'v', code: 'KeyV', ctrlKey: true }

test('a key an input method is using stays with it', () => {
  const enter = { key: 'Enter', code: 'Enter', keyCode: 13 }
  expect(taken(enter)).toMatchObject({ code: 'Enter', text: '' })
  // Safari has ended the composition by the time the key that confirms it arrives.
  expect(taken({ ...enter, keyCode: 229 })).toBeUndefined()
  expect(taken({ ...enter, isComposing: true })).toBeUndefined()
  expect(taken({ key: 'Process', code: 'Enter' })).toBeUndefined()
  expect(taken({ key: 'Dead', code: 'KeyE', altKey: true })).toBeUndefined()
})

test('remapped editing keys follow their names even with Ctrl held', () => {
  expect(taken({ key: 'Backspace', code: 'CapsLock', keyCode: 8 })?.code).toBe('Backspace')
  for (const key of ['Backspace', 'Delete', 'Enter', 'Escape']) {
    expect(taken({ key, code: 'KeyC', ctrlKey: true })).toMatchObject({
      code: key,
      text: '',
      modifiers: { control: 'unknown' },
    })
    expect(taken({ key, code: '' })).toBeUndefined()
  }
  expect(taken({ key: 'Backspace', code: 'KeyV', keyCode: 8, ctrlKey: true })?.code).toBe(
    'Backspace',
  )
})

test('navigation and function keys keep their positions outside the number pad', () => {
  for (const key of ['ArrowLeft', 'Home', 'End', 'Insert', 'PageUp', 'F1']) {
    expect(taken({ key, code: 'KeyA' })?.code).toBe('KeyA')
  }
  expect(taken({ key: 'Tab', code: 'KeyA' })).toBeUndefined()
})

test('number pad editing and navigation keys keep their keypad identity', () => {
  expect(taken({ key: 'Enter', code: 'NumpadEnter' })?.code).toBe('NumpadEnter')
  expect(taken({ key: 'Backspace', code: 'NumpadBackspace' })?.code).toBe('NumpadBackspace')
  expect(taken({ key: 'ArrowLeft', code: 'Numpad4' })?.code).toBe('NumpadLeft')
  expect(taken({ key: 'Home', code: 'Numpad7' })?.code).toBe('NumpadHome')
  expect(taken({ key: 'Delete', code: 'NumpadDecimal' })?.code).toBe('NumpadDelete')
  expect(taken({ key: 'Unidentified', code: 'Numpad5', keyCode: 12 })?.code).toBe('NumpadBegin')
})

test('text, Tab, Meta shortcuts and AltGraph characters stay with the browser', () => {
  expect(taken({})).toBeUndefined()
  expect(taken({ key: 'A', shiftKey: true })).toBeUndefined()
  expect(taken({ key: 'Tab', code: 'Tab' })).toBeUndefined()
  expect(taken({ key: 'Tab', code: 'Tab', shiftKey: true })).toBeUndefined()
  expect(taken({ key: 'r', code: 'KeyR', metaKey: true })).toBeUndefined()
  expect(taken({ key: 'ContextMenu', code: 'ContextMenu' })).toBeUndefined()
  expect(
    taken({ key: '@', code: 'KeyQ', ctrlKey: true, altKey: true, altGraph: true }),
  ).toBeUndefined()
  expect(taken({ key: 'Enter', code: '' })).toBeUndefined()
})

test('a chord is taken, but Option types characters on an Apple keyboard', () => {
  expect(taken({ key: 'r', code: 'KeyR', ctrlKey: true })).toMatchObject({
    code: 'KeyR',
    text: 'r',
  })
  const alt = { key: 'd', code: 'KeyD', altKey: true }
  expect(taken(alt)).toMatchObject({ code: 'KeyD', text: 'd' })
  expect(taken(alt, true)).toBeUndefined()
  expect(taken({ key: 'ArrowLeft', code: 'ArrowLeft', altKey: true }, true)).toBeDefined()
})

test('on a Mac, Command and Option with an arrow or Backspace edit by line and by word', () => {
  const sent = (event: Press, apple = true) => macEdit(press(event), apple)
  const left = { key: 'ArrowLeft', code: 'ArrowLeft' }
  const backspace = { key: 'Backspace', code: 'Backspace' }
  expect(sent({ ...left, metaKey: true })).toBe('\x01')
  expect(sent({ ...backspace, metaKey: true })).toBe('\x15')
  expect(sent({ ...left, altKey: true })).toBe('\x1bb')
  // Every other chord is the browser's, or a key like any other.
  expect(sent(left)).toBeUndefined()
  expect(sent({ ...left, metaKey: true, shiftKey: true })).toBeUndefined()
  expect(sent({ ...left, metaKey: true, altKey: true })).toBeUndefined()
  expect(sent({ ...left, metaKey: true, isComposing: true })).toBeUndefined()
  expect(sent({ ...backspace, altKey: true })).toBeUndefined()
  expect(sent({ key: 'r', code: 'KeyR', metaKey: true })).toBeUndefined()
  expect(sent({ ...left, metaKey: true }, false)).toBeUndefined()
})

test('the paste shortcut is Ctrl+V, or Cmd+V on an Apple keyboard', () => {
  const commandV = { key: 'v', code: 'KeyV', metaKey: true }
  expect(isPasteShortcut(press(CTRL_V), false)).toBe(true)
  expect(isPasteShortcut(press({ ...CTRL_V, key: 'V', shiftKey: true }), false)).toBe(true)
  expect(isPasteShortcut(press({ ...CTRL_V, altKey: true }), false)).toBe(false)
  expect(isPasteShortcut(press(commandV), true)).toBe(true)
  expect(isPasteShortcut(press(commandV), false)).toBe(false)
  // There Ctrl+V is a key for the shell: the next one is taken literally.
  expect(isPasteShortcut(press(CTRL_V), true)).toBe(false)
  expect(taken(CTRL_V)).toBeUndefined()
  expect(taken(CTRL_V, true)).toMatchObject({ code: 'KeyV', text: 'v' })
})

test('Ctrl+V follows the shortcut letter on Dvorak, Russian and Hebrew keyboards', () => {
  expect(taken({ ...CTRL_V, code: 'Period', keyCode: 86 })).toBeUndefined()
  expect(taken({ ...CTRL_V, key: 'k', keyCode: 75 })).toMatchObject({ text: 'k' })
  expect(taken({ ...CTRL_V, key: 'м', keyCode: 86 })).toBeUndefined()
  expect(taken({ ...CTRL_V, key: 'ה', keyCode: 86 })).toBeUndefined()
})

test('AltGr leaves text to the browser but sends editing keys during startup', () => {
  const held = { altGraph: true, ctrlKey: true, altKey: true }
  expect(taken({ ...held, key: 'Escape', code: 'CapsLock' })).toMatchObject({
    code: 'Escape',
    modifiers: { control: 'unknown', alt: 'unknown' },
  })
  expect(taken({ ...held, key: 'Backspace', code: 'KeyV', keyCode: 8 })?.code).toBe('Backspace')
  expect(taken({ ...held, key: '@', code: 'KeyQ' })).toBeUndefined()
})

function touchControl() {
  let input!: TerminalInputHandler
  const sent: TerminalKeyInput[] = []
  const terminal = {
    connectInput(handler: TerminalInputHandler) {
      input = handler
      return { dispose() {} }
    },
    key: (key: TerminalKeyInput) => sent.push(key),
  } as unknown as Terminal
  const keys = connectKeys(terminal, () => {})
  const send = (key: Press) =>
    input({
      type: 'key',
      event: { ...press(key), type: 'keydown' } as KeyboardEvent,
    })
  keys.toggleControl()
  return { keys, send, sent }
}

const ctrlCases = ctrlLetters.map((sample) => [sample.label, sample] as const)

test.each(ctrlCases)('%s at startup and with touch Ctrl', async (_, sample) => {
  const { modifierCapsLock, ...letter } = sample.press
  const event = {
    ...letter,
    getModifierState: (name: string) => name === 'CapsLock' && modifierCapsLock,
  }
  const { keys, send, sent } = touchControl()
  const session = await TerminalSession.create()
  try {
    const startup = taken({ ...event, ctrlKey: true })!
    expect(send(event)).toBe('claim')
    const touch = sent[0]!
    const bytes = (key: TerminalKeyInput) => new TextDecoder().decode(session.key(key))
    const early = bytes(startup)
    const legacy = bytes(touch)
    session.write('\x1b[>1u')
    const kitty = bytes(touch)
    session.write('\x1b[>5u')
    expect({ early, legacy, kitty, alternate: bytes(touch) }).toEqual({
      early: sample.legacy,
      legacy: sample.legacy,
      kitty: sample.kitty,
      alternate: sample.alternate,
    })
  } finally {
    session.dispose()
    keys.dispose()
  }
})

test('touch Ctrl stays armed for paste and takes Dvorak K', () => {
  const { keys, send, sent } = touchControl()
  expect(send({ ...CTRL_V, code: 'Period', keyCode: 86 })).toBe('pass')
  expect(send({ ...CTRL_V, key: 'м', keyCode: 86 })).toBe('pass')
  expect(send({ ...CTRL_V, key: 'k', keyCode: 75 })).toBe('claim')
  expect(sent).toMatchObject([{ text: 'k', modifiers: { control: 'unknown' } }])
  keys.dispose()
})

test.each([
  ['Backspace', 'CapsLock', 8, 'Backspace'],
  ['Backspace', 'KeyV', 8, 'Backspace'],
  ['ArrowLeft', 'Numpad4', 37, 'NumpadLeft'],
  ['Unidentified', 'Numpad5', 12, 'NumpadBegin'],
  ['Enter', 'NumpadEnter', 13, 'NumpadEnter'],
])('touch Ctrl sends %s on %s with its terminal code', (key, code, keyCode, expected) => {
  const { keys, send, sent } = touchControl()
  expect(send({ key, code, keyCode })).toBe('claim')
  expect(sent).toMatchObject([{ code: expected, modifiers: { control: 'unknown' } }])
  keys.dispose()
})

test('touch Ctrl preserves Alt on remapped keys and leaves AltGr text and composition alone', () => {
  const { keys, send, sent } = touchControl()
  expect(send({ key: '@', code: 'KeyQ', altGraph: true })).toBe('pass')
  expect(send({ key: 'Enter', code: 'Enter', keyCode: 229 })).toBe('pass')
  expect(send({ key: 'Escape', code: 'CapsLock', altKey: true, altGraph: true })).toBe('claim')
  expect(sent).toMatchObject([
    { code: 'Escape', modifiers: { control: 'unknown', alt: 'unknown' } },
  ])
  keys.dispose()
})

test('Ctrl+C takes ASCII text first and falls back to physical C for non-ASCII input', () => {
  const ctrlC = { key: 'c', code: 'KeyC', ctrlKey: true }
  expect(interrupts(ctrlC)).toBe(true)
  expect(interrupts({ ...ctrlC, key: 'C' })).toBe(true)
  expect(interrupts({ ...ctrlC, key: 'с' })).toBe(true)
  // On Dvorak, C is where I is on QWERTY, and J is where C is.
  expect(interrupts({ ...ctrlC, code: 'KeyI' })).toBe(true)
  expect(interrupts({ ...ctrlC, key: 'j' })).toBe(false)
  expect(interrupts({ ...ctrlC, key: '.' })).toBe(false)
  expect(interrupts({ ...ctrlC, key: '3' })).toBe(false)
  expect(interrupts({ ...ctrlC, key: ' ' })).toBe(false)
  expect(interrupts({ ...ctrlC, key: 'é' })).toBe(true)
  expect(interrupts({ ...ctrlC, altKey: true })).toBe(false)
  expect(interrupts({ ...ctrlC, shiftKey: true })).toBe(false)
  expect(interrupts({ key: 'c', code: 'KeyC', altKey: true })).toBe(false)
})
