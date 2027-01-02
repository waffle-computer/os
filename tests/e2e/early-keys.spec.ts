import { expect, type Page } from '@playwright/test'
import { WM_CATALOGUE } from '../../src/wm'
import { ctrlLetters } from '../ctrl-letters'
import { paste } from './console'
import { FIRST_TERMINAL, windowFrame } from './desktop'
import {
  type Around,
  aroundOpens,
  BOOT_PACKAGE,
  openWithoutTerminal,
  softEdit,
  softType,
} from './early'
import { holdAsset } from './held-asset'
import { shellOptions } from './shell-options'
import { current, loaded, test, WorkspaceProfile } from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })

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
  readonly keyCode?: number
  readonly modifierAltGraph?: boolean
  readonly modifierCapsLock?: boolean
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

// Dvorak, Russian, Hebrew, remapped editing keys and keypad navigation.
const layoutKeys: readonly Press[] = [
  { key: 'v', code: 'Period', keyCode: 86, ctrlKey: true },
  { key: 'k', code: 'KeyV', keyCode: 75, ctrlKey: true },
  { key: 'м', code: 'KeyV', keyCode: 86, ctrlKey: true },
  { key: 'ה', code: 'KeyV', keyCode: 86, ctrlKey: true },
  { key: 'Backspace', code: 'CapsLock', keyCode: 8 },
  { key: 'Backspace', code: 'KeyV', keyCode: 8, ctrlKey: true },
  { key: 'Delete', code: 'KeyD' },
  { key: 'Enter', code: 'KeyE' },
  { key: 'Escape', code: 'CapsLock' },
  { key: 'Escape', code: 'Escape', altKey: true, ctrlKey: true, modifierAltGraph: true },
  { key: 'ArrowLeft', code: 'Numpad4' },
  { key: 'Delete', code: 'NumpadDecimal' },
  { key: 'Clear', code: 'Numpad5', keyCode: 12 },
]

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
  layoutKeys,
)

const PASTES: readonly string[] = [
  'one line',
  'two\nlines\r\nand a third\r',
  'tab\tbell\x07null\x00interrupt\x03end\x04escape\x1b[31mdelete\x7f',
  'é 🧇 日本',
]
const EDITS = ['deleteContentBackward', 'insertLineBreak'] as const

/** The chords that edit by line and by word on a Mac, then some that stay the browser's. */
const MAC_EDITS: readonly Press[] = [
  { key: 'ArrowLeft', code: 'ArrowLeft', metaKey: true },
  { key: 'ArrowRight', code: 'ArrowRight', metaKey: true },
  { key: 'Backspace', code: 'Backspace', metaKey: true },
  { key: 'ArrowLeft', code: 'ArrowLeft', altKey: true },
  { key: 'ArrowRight', code: 'ArrowRight', altKey: true },
]
const MAC_BROWSER_KEYS: readonly Press[] = [
  { key: 'r', code: 'KeyR', metaKey: true },
  { key: 'a', code: 'KeyA', metaKey: true },
  { key: 'v', code: 'KeyV', metaKey: true },
]

const label = ({ code, ctrlKey, altKey, shiftKey, metaKey }: Press) =>
  [ctrlKey && 'Ctrl', altKey && 'Alt', shiftKey && 'Shift', metaKey && 'Meta', code]
    .filter(Boolean)
    .join('+')

/** What was typed, for the report of a difference, in the order `typeAll` types it. */
const LABELS: readonly string[] = KEYS.map(label).concat(
  PASTES.map((text) => `paste ${JSON.stringify(text)}`),
  EDITS,
)

/**
 * Presses each of `keys` in the focused element, and says which the browser did not get. A key
 * that types a character types it unless the page took the key.
 */
const pressAll = (page: Page, keys: readonly Press[]) =>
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
        if (document.activeElement !== target || !insert(mark))
          throw new Error(`Could not mark the input after ${JSON.stringify(init)}`)
        return press.defaultPrevented
      })
    },
    { keys, mark: MARK },
  )

/** Types every key, paste and edit, and says which keys the browser did not get. */
async function typeAll(page: Page) {
  const kept = await pressAll(page, KEYS)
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
 * Record the window's encoded input. Hold the real shell's output until both samples
 * use the same keyboard modes, then let the pending write reach the original display.
 */
function recordInput(wrap: (use: Around) => void) {
  const release = Promise.withResolvers<void>()
  const record = { sent: '', release: () => release.resolve() }
  wrap(async (open, geometry, callbacks) => {
    const display = callbacks.output
    const write = display.write
    display.write = async (bytes) => {
      await release.promise
      display.write = write
      return write.call(display, bytes)
    }
    const port = await open(geometry, callbacks)
    const decoder = new TextDecoder()
    const send = (bytes: Uint8Array) => {
      record.sent += decoder.decode(bytes, { stream: true })
      return Promise.resolve()
    }
    if (!port) return null
    const original = port.io.send
    port.io.send = send
    record.release = () => {
      port.io.send = original
      release.resolve()
    }
    return port
  })
  return record
}

async function recordTerminal(page: Page) {
  const around = await aroundOpens(await current(page))
  const record = await around.evaluateHandle(recordInput)
  /** What was sent up to `END`, and forgets it. */
  async function take() {
    const sent = () => record.evaluate((r) => r.sent)
    await expect.poll(sent, { timeout: 60_000 }).toContain(END)
    return record.evaluate((r) => {
      const { sent } = r
      r.sent = ''
      return sent
    })
  }
  return {
    take,
    [Symbol.asyncDispose]: async () => {
      await record.evaluate((r) => r.release())
      await record.dispose()
    },
  }
}

/** The bytes of each input after the last interrupt, with its label. */
function inputs(sent: string, all: readonly string[]): readonly string[] {
  const bytes = sent
    .slice(Math.max(sent.lastIndexOf(INTERRUPT), 0))
    .split(MARK)
    .slice(0, -1)
  const labels = all.slice(-bytes.length)
  return bytes.map((text, index) => `${labels[index]}: ${JSON.stringify(text)}`)
}

/** What comes after the last key that interrupts. */
const COMPARED = LABELS.length - KEYS.findLastIndex(isInterrupt)

/**
 * Does `type` before there is a terminal and again in the one that opens, each ending in `END`.
 * Returns what was sent for each and what `type` returned.
 */
async function typeTwice<T>(page: Page, labels: readonly string[], type: () => Promise<T>) {
  const boot = await holdAsset(page, BOOT_PACKAGE)
  const wasm = await openWithoutTerminal(page)
  const keptEarly = await type()
  wasm.release()
  await loaded(page)
  await using record = await recordTerminal(page)
  boot.release()
  const early = inputs(await record.take(), labels)

  const input = windowFrame(page, FIRST_TERMINAL).locator('textarea')
  await expect(input).toHaveCount(1)
  await input.focus()
  const keptLive = await type()
  const live = inputs(await record.take(), labels)
  return { early, live, keptEarly, keptLive }
}

test('keys and pastes before there is a terminal send what they send in one', async ({ page }) => {
  // Use the stock Desktop so the command bar and workspace shortcuts don't take terminal keys.
  await shellOptions(page, '', '{}')
  const { early, live, keptEarly, keptLive } = await typeTwice(page, LABELS, () => typeAll(page))
  expect(live).toHaveLength(COMPARED)
  expect(early).toEqual(live)

  // The field never keeps a key from the browser that a terminal lets through.
  expect(LABELS.filter((_, index) => keptEarly[index] && !keptLive[index])).toEqual([])
})

test('startup Ctrl follows the layout with Caps Lock and Shift', async ({ page }) => {
  // An interrupt discards everything before it. Start with Dvorak Ctrl+C under Caps Lock.
  const first = ctrlLetters.find(
    ({ press }) => press.code === 'KeyI' && press.key === 'C' && press.modifierCapsLock,
  )!
  const samples = [first].concat(ctrlLetters.filter(({ legacy }) => legacy !== INTERRUPT))
  const presses = samples.map(({ press }) => ({ ...press, ctrlKey: true }))
  const labels = samples.map(({ label }) => label)
  const { early, live } = await typeTwice(page, labels, async () => {
    await pressAll(page, presses)
    await softType(page, END)
  })
  const expected = samples.map(({ label, legacy }) => `${label}: ${JSON.stringify(legacy)}`)
  expect(early).toEqual(expected)
  expect(live).toEqual(expected)
})

test('on a Mac, keys that edit by line and by word send the same before there is a terminal', async ({
  page,
}) => {
  await page.addInitScript(() =>
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' }),
  )
  const presses = MAC_EDITS.concat(MAC_BROWSER_KEYS)
  const { early, live, keptEarly } = await typeTwice(page, presses.map(label), async () => {
    const kept = await pressAll(page, presses)
    await softType(page, END)
    return kept
  })
  expect(early).toEqual(live)
  expect(keptEarly).toEqual(presses.map((press) => MAC_EDITS.includes(press)))
})
