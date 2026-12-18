import { expect, type Page } from '@playwright/test'
import { WM_CATALOGUE } from '../../src/wm'
import { paste } from './console'
import { FIRST_TERMINAL, windowFrame } from './desktop'
import { BOOT_PACKAGE, openWithoutTerminal, softEdit, softType } from './early'
import { current, holdAsset, loaded, test } from './workspace'

const INTERRUPT = '\x03'
/** Typed after each input, to tell one input's bytes from the next one's. */
const MARK = '¶'
/** Typed last. */
const END = '§'

test.describe.configure({ timeout: 180_000 })

/** A key, as the `KeyboardEvent` options that say which and with what held. */
interface Press {
  readonly key: string
  readonly code: string
  readonly ctrlKey?: boolean
  readonly altKey?: boolean
  readonly shiftKey?: boolean
  readonly metaKey?: boolean
}

/** A key's code, and what it types alone and with Shift. */
type Key = readonly [code: string, plain: string, shifted: string]

const letters: readonly Key[] = Array.from('abcdefghijklmnopqrstuvwxyz', (letter) => {
  const capital = letter.toUpperCase()
  return [`Key${capital}`, letter, capital]
})
const digits: readonly Key[] = Array.from(')!@#$%^&*(', (shifted, digit) => [
  `Digit${digit}`,
  String(digit),
  shifted,
])
const punctuation: readonly Key[] = [
  ['Minus', '-', '_'],
  ['Equal', '=', '+'],
  ['BracketLeft', '[', '{'],
  ['BracketRight', ']', '}'],
  ['Backslash', '\\', '|'],
  ['Semicolon', ';', ':'],
  ['Quote', "'", '"'],
  ['Backquote', '`', '~'],
  ['Comma', ',', '<'],
  ['Period', '.', '>'],
  ['Slash', '/', '?'],
  ['Space', ' ', ' '],
  ['Numpad5', '5', '5'],
  ['NumpadAdd', '+', '+'],
]
const named: readonly Key[] = [
  'Enter',
  'Backspace',
  'Escape',
  'Insert',
  'Delete',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
]
  .concat(Array.from({ length: 13 }, (_, index) => `F${index + 1}`))
  .map((name) => [name, name, name])
const numpadEnter: Key = ['NumpadEnter', 'Enter', 'Enter']
const keys = letters.concat(digits, punctuation, named, [numpadEnter])

const HELD = [false, true]
const combinations = HELD.flatMap((ctrlKey) =>
  HELD.flatMap((altKey) => HELD.map((shiftKey) => ({ ctrlKey, altKey, shiftKey }))),
)

/** The window manager's Alt+Shift chords, which no terminal sees. */
const WM_CHORDS = new Set(WM_CATALOGUE.map(({ keys }) => keys))
const isWmChord = ({ code, ctrlKey, altKey, shiftKey }: Press) =>
  Boolean(altKey && shiftKey && !ctrlKey && WM_CHORDS.has(`Alt+Shift+[${code}]`))
const isInterrupt = ({ code, ctrlKey }: Press) => Boolean(ctrlKey && code === 'KeyC')

const presses: readonly Press[] = keys
  .flatMap(([code, plain, shifted]) =>
    combinations.map((held) => ({ code, key: held.shiftKey ? shifted : plain, ...held })),
  )
  .filter((press) => !isWmChord(press))

/** Keys the early field leaves to the browser, whatever a terminal does with them. */
const browserKeys: readonly Press[] = [
  { key: 'Tab', code: 'Tab' },
  { key: 'Tab', code: 'Tab', shiftKey: true },
  { key: 'ContextMenu', code: 'ContextMenu' },
  { key: 'r', code: 'KeyR', metaKey: true },
  { key: 'v', code: 'KeyV', metaKey: true },
  { key: 'ArrowLeft', code: 'ArrowLeft', metaKey: true },
]
// An interrupt takes back what came before it, so those go first, with plain Ctrl+C the last of
// them: what is compared starts there.
const KEYS = browserKeys.concat(
  presses.filter(isInterrupt).toReversed(),
  presses.filter((press) => !isInterrupt(press)),
)

const PASTES: readonly string[] = [
  'one line',
  'two\nlines\r\nand a third\r',
  'tab\tbell\x07null\x00interrupt\x03end\x04escape\x1b[31mdelete\x7f',
  'é 🧇 日本',
]
const EDITS = ['deleteContentBackward', 'insertLineBreak'] as const

const label = ({ code, ctrlKey, altKey, shiftKey }: Press) =>
  [ctrlKey && 'Ctrl', altKey && 'Alt', shiftKey && 'Shift', code].filter(Boolean).join('+')

/** What was typed, for the report of a difference, in the order `typeAll` types it. */
const LABELS: readonly string[] = KEYS.map(label).concat(
  PASTES.map((text) => `paste ${JSON.stringify(text)}`),
  EDITS,
)

/**
 * Presses each of `KEYS` in the focused element, and says which the browser did not get. A key
 * that types a character types it unless the page took the key.
 */
const pressAll = (page: Page) =>
  page.evaluate(
    ({ keys, mark }) => {
      const target = document.activeElement!
      const insert = (text: string) => document.execCommand('insertText', false, text)
      const types = ({ key, ctrlKey, altKey, metaKey }: Press) =>
        Array.from(key).length === 1 && !ctrlKey && !altKey && !metaKey
      return keys.map((init) => {
        const press = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true })
        if (target.dispatchEvent(press) && types(init)) insert(init.key)
        target.dispatchEvent(new KeyboardEvent('keyup', { ...init, bubbles: true }))
        insert(mark)
        return press.defaultPrevented
      })
    },
    { keys: KEYS, mark: MARK },
  )

/** Types every key, paste and edit, and says which keys the browser did not get. */
async function typeAll(page: Page) {
  const kept = await pressAll(page)
  for (const text of PASTES) {
    await paste(page, text)
    await softType(page, MARK)
  }
  for (const edit of EDITS) {
    await softEdit(page, edit)
    await softType(page, MARK)
  }
  await softType(page, END)
  return kept
}

/**
 * Keeps what the next terminal window sends its shell, in place of sending it. The shell's output
 * is dropped too, so nothing changes how the terminal encodes keys.
 */
async function recordTerminal(page: Page) {
  const session = await current(page)
  const record = await session.evaluateHandle((s) => {
    const record = { sent: '' }
    const open = s.openExtraTerminal.bind(s)
    s.openExtraTerminal = async (geometry, callbacks) => {
      const port = await open(geometry, { ...callbacks, output: () => {} })
      const decoder = new TextDecoder()
      const send = (bytes: Uint8Array) => {
        record.sent += decoder.decode(bytes, { stream: true })
        return Promise.resolve()
      }
      if (port) Object.assign(port.io, { send })
      return port
    }
    return record
  })
  /** What was sent up to `END`, and forgets it. */
  return async () => {
    const sent = () => record.evaluate((r) => r.sent)
    await expect.poll(sent, { timeout: 60_000 }).toContain(END)
    return record.evaluate((r) => {
      const { sent } = r
      r.sent = ''
      return sent
    })
  }
}

/** The bytes of each input after the last interrupt, with its label. */
function inputs(sent: string): readonly string[] {
  const bytes = sent.slice(sent.lastIndexOf(INTERRUPT)).split(MARK).slice(0, -1)
  const labels = LABELS.slice(-bytes.length)
  return bytes.map((text, index) => `${labels[index]}: ${JSON.stringify(text)}`)
}

/** What comes after the last key that interrupts. */
const COMPARED = LABELS.length - KEYS.findLastIndex(isInterrupt)

test('keys and pastes before there is a terminal send what they send in one', async ({ page }) => {
  const boot = await holdAsset(page, BOOT_PACKAGE)
  const wasm = await openWithoutTerminal(page)
  const keptEarly = await typeAll(page)
  wasm.release()
  await loaded(page)
  const sent = await recordTerminal(page)
  boot.release()
  const early = inputs(await sent())

  const input = windowFrame(page, FIRST_TERMINAL).locator('textarea')
  await expect(input).toHaveCount(1)
  await input.focus()
  const keptLive = await typeAll(page)
  const live = inputs(await sent())
  expect(live).toHaveLength(COMPARED)
  expect(early).toEqual(live)

  // The field never keeps a key from the browser that a terminal lets through.
  expect(LABELS.filter((_, index) => keptEarly[index] && !keptLive[index])).toEqual([])
})
