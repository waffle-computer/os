import { expect, type Page } from '@playwright/test'
import { ShellMode } from '../../src/wm'
import { holdAsset, waitForAsset } from './held-asset'
import { navigate } from './navigation'
import { current, shellUrl, type Fixture } from './workspace'

/** The terminal's code, which every view needs. */
export const TERMINAL_WASM = '**/ghostty-vt-*.wasm'
/** What the first fork of a boot waits for. */
export const FORK_WASM = '**/wafflify-*.wasm'
/** A package every boot installs before it starts init. */
export const BOOT_PACKAGE = '**/bash.wasm'

/** Opens Desktop mode with the terminal's code held, so the page has no terminal at all. */
export async function openWithoutTerminal(page: Page) {
  const wasm = await holdAsset(page, TERMINAL_WASM)
  // A test can also hold scripts that the page names, and `load` can wait for those.
  await navigate(page, shellUrl('/', ShellMode.Desktop), { waitUntil: 'commit' })
  await waitForAsset(page, wasm)
  return wasm
}

interface Answer {
  readonly open: boolean
  /** What the session throws in place of a plain refusal. */
  readonly error?: string
}

interface Requests {
  /** One for each window that asked for a terminal. */
  readonly answers: ((answer: Answer) => void)[]
  /** How many of the terminals opened were closed. */
  closed: number
}

type Open = Fixture['openExtraTerminal']
type Port = NonNullable<Fixture['firstShell']>
type Around = (open: Open, ...args: Parameters<Open>) => ReturnType<Open>

/** Runs in the page. */
function opensOf(session: Fixture) {
  const own = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(session), 'firstShell')!
  return (use: Around) => {
    session.openExtraTerminal = use.bind(null, session.openExtraTerminal.bind(session))
    const get = () => {
      const port: Port | undefined = own.get!.call(session)
      if (!port) return undefined
      const open = use.bind(null, port.open.bind(port))
      return { ready: port.ready, close: port.close.bind(port), open }
    }
    Object.defineProperty(session, 'firstShell', { configurable: true, get })
  }
}

/**
 * A function in the page that puts `use` around every way a window gets its terminal: the first
 * window takes the shell that init starts, and later ones ask for theirs.
 */
export function aroundOpens(session: Awaited<ReturnType<typeof current>>) {
  return session.evaluateHandle(opensOf)
}

/**
 * Holds each terminal window's port until the test opens or refuses it, by the order the windows
 * asked for them. The hold outlives a reboot.
 */
export async function queueTerminals(page: Page, { holdFirstPort = false } = {}) {
  const session = await current(page)
  const around = await aroundOpens(session)
  const requests = await around.evaluateHandle((wrap, holdFirst) => {
    const requests: Requests = { answers: [], closed: 0 }
    wrap(async (open, ...args) => {
      // To exercise a late success, hold a real, already granted port. A request delayed
      // before allocation now observes the window's cancellation and returns no port.
      const held = holdFirst && !requests.answers.length ? await open(...args) : undefined
      const answered = Promise.withResolvers<Answer>()
      requests.answers.push(answered.resolve)
      const answer = await answered.promise
      if (!answer.open) {
        await held?.close()
        if (answer.error) throw new Error(answer.error)
        return null
      }
      const port = held === undefined ? await open(...args) : held
      if (!port) return null
      const close = async () => {
        await port.close()
        requests.closed++
      }
      return { ...port, close }
    })
    return requests
  }, holdFirstPort)
  const asked = () => requests.evaluate(({ answers }) => answers.length)
  const send = async (index: number, answer: Answer) => {
    await expect.poll(asked).toBeGreaterThan(index)
    await requests.evaluate(({ answers }, args) => answers[args.index]!(args.answer), {
      index,
      answer,
    })
  }
  return {
    asked,
    closed: () => requests.evaluate(({ closed }) => closed),
    open: (index: number) => send(index, { open: true }),
    refuse: (index: number, error?: string) => send(index, { open: false, error }),
  }
}

/** What a soft keyboard does for text it inserts. */
export const softType = (page: Page, text: string) =>
  page.evaluate((data) => document.execCommand('insertText', false, data), text)

/**
 * A soft keyboard's delete or new line, which comes with no key a terminal knows. The browser
 * edits the field itself unless the page takes the edit.
 */
export const softEdit = (page: Page, inputType: 'deleteContentBackward' | 'insertLineBreak') =>
  page.evaluate((type) => {
    const edit = new InputEvent('beforeinput', { inputType: type, bubbles: true, cancelable: true })
    if (!document.activeElement!.dispatchEvent(edit)) return
    document.execCommand(type === 'insertLineBreak' ? 'insertLineBreak' : 'delete')
  }, inputType)
