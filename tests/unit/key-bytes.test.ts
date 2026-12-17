import { expect, test } from 'bun:test'
import { TerminalSession, type TerminalKeyInput, type TerminalModifiers } from 'ghostty-webgpu/core'
import { keySequence, type KeyPress } from '../../src/ui/key-bytes'

interface Press {
  readonly key: string
  readonly code: string
  readonly ctrl?: boolean
  readonly alt?: boolean
  readonly shift?: boolean
  readonly meta?: boolean
  readonly altGraph?: boolean
}

const event = (press: Press): KeyPress => ({
  key: press.key,
  code: press.code,
  ctrlKey: press.ctrl ?? false,
  altKey: press.alt ?? false,
  shiftKey: press.shift ?? false,
  metaKey: press.meta ?? false,
  isComposing: false,
  getModifierState: (name) => name === 'AltGraph' && (press.altGraph ?? false),
})

/** The key as the live terminal's input owner hands it to Ghostty. */
function ghosttyInput(press: Press): TerminalKeyInput {
  const modifiers: TerminalModifiers = {
    control: press.ctrl ? 'left' : undefined,
    alt: press.alt ? 'left' : undefined,
    shift: press.shift ? 'left' : undefined,
  }
  const text = Array.from(press.key).length === 1 ? press.key : ''
  return { action: 'press', code: press.code, composing: false, text, modifiers }
}

const wasm = await Bun.file(
  new URL(import.meta.resolve('ghostty-webgpu/ghostty-vt.wasm')),
).arrayBuffer()
const ghostty = await TerminalSession.create({ runtime: { kind: 'owned', options: { wasm } } })
const decoder = new TextDecoder()
const live = (press: Press) => decoder.decode(ghostty.key(ghosttyInput(press)) as Uint8Array)

/** Keys a line editor uses, which the field sends as the live terminal does. */
const ENCODED: readonly Press[] = [
  { key: 'Enter', code: 'Enter' },
  { key: 'Backspace', code: 'Backspace' },
  { key: 'Escape', code: 'Escape' },
  { key: 'ArrowUp', code: 'ArrowUp' },
  { key: 'ArrowDown', code: 'ArrowDown' },
  { key: 'ArrowRight', code: 'ArrowRight' },
  { key: 'ArrowLeft', code: 'ArrowLeft' },
  { key: 'Home', code: 'Home' },
  { key: 'End', code: 'End' },
  { key: 'Delete', code: 'Delete' },
  { key: 'Insert', code: 'Insert' },
  { key: 'PageUp', code: 'PageUp' },
  { key: 'PageDown', code: 'PageDown' },
  { key: 'ArrowLeft', code: 'ArrowLeft', alt: true },
  { key: 'ArrowRight', code: 'ArrowRight', ctrl: true },
  { key: 'ArrowUp', code: 'ArrowUp', shift: true },
  { key: 'Delete', code: 'Delete', ctrl: true },
  { key: 'c', code: 'KeyC', ctrl: true },
  { key: 'u', code: 'KeyU', ctrl: true },
  { key: 'r', code: 'KeyR', ctrl: true },
  { key: 'C', code: 'KeyC', ctrl: true },
  { key: 'u', code: 'KeyU', ctrl: true, alt: true },
  { key: 'd', code: 'KeyD', alt: true },
  { key: 'B', code: 'KeyB', alt: true, shift: true },
  { key: '.', code: 'Period', alt: true },
  { key: 'Enter', code: 'Enter', alt: true },
  { key: 'Backspace', code: 'Backspace', alt: true },
  { key: 'Escape', code: 'Escape', alt: true },
  { key: 'Backspace', code: 'Backspace', ctrl: true },
  { key: 'Backspace', code: 'Backspace', ctrl: true, alt: true },
  { key: 'F1', code: 'F1' },
  { key: 'F4', code: 'F4' },
  { key: 'F5', code: 'F5' },
  { key: 'F10', code: 'F10' },
  { key: 'F11', code: 'F11' },
  { key: 'F12', code: 'F12' },
  { key: 'F1', code: 'F1', shift: true },
  { key: 'F2', code: 'F2', alt: true },
  { key: 'F3', code: 'F3' },
  { key: 'F3', code: 'F3', ctrl: true, alt: true },
  { key: 'F4', code: 'F4', shift: true },
  { key: 'F5', code: 'F5', ctrl: true },
  { key: 'F12', code: 'F12', alt: true },
]

for (const press of ENCODED) {
  test(`${JSON.stringify(press)} sends what the live terminal sends`, () => {
    expect(keySequence(event(press), false)).toBe(live(press))
  })
}

test('Ctrl with a letter on another layout names the letter at its place', () => {
  expect(keySequence(event({ key: 'с', code: 'KeyC', ctrl: true }), false)).toBe('\x03')
})

test('text, Tab, paste and shortcuts a terminal lets through stay with the browser', () => {
  const left: readonly Press[] = [
    { key: 'a', code: 'KeyA' },
    { key: 'A', code: 'KeyA', shift: true },
    { key: 'Tab', code: 'Tab' },
    { key: 'Tab', code: 'Tab', shift: true },
    { key: 'v', code: 'KeyV', ctrl: true },
    { key: 'r', code: 'KeyR', meta: true },
    { key: '@', code: 'KeyQ', ctrl: true, alt: true, altGraph: true },
    { key: 'Enter', code: 'Enter', shift: true },
  ]
  for (const press of left) expect(keySequence(event(press), false)).toBeUndefined()
})

test('Option types a character on Apple keyboards, and moves by word with the arrows', () => {
  expect(keySequence(event({ key: '∂', code: 'KeyD', alt: true }), true)).toBeUndefined()
  expect(keySequence(event({ key: 'd', code: 'KeyD', alt: true }), true)).toBeUndefined()
  expect(keySequence(event({ key: 'ArrowLeft', code: 'ArrowLeft', alt: true }), true)).toBe(
    '\x1b[1;3D',
  )
})
