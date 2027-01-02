import { expect, type Page } from '@playwright/test'
import { ShellReadiness } from '../../src/session/shell-startup'
import type { TerminalIo } from '../../src/session/terminal-io'
import { Phase } from '../../src/session/state'
import { ShellMode } from '../../src/shell-mode'
import { screen } from './console'
import { openDesktop } from './desktop'
import { navigate } from './navigation'
import { current, type Fixture, loaded, shellUrl, test } from './workspace'

const RAN = '/tmp/ran'
/** Writes one line per run, and prints text the typed line does not contain. */
const COMMAND = `echo run >>${RAN}; echo $((40+2))`
const PRINTED = '42\r\n'
const TAKEN_BACK = `echo lost >>${RAN}`
const CTRL_C = '\x03'
const CONTROL_SEQUENCE = '\x1b['
const PROMPT_MARK = '\x1b]133;'
const BELL = '\x07'
const CURSOR_QUERY = '\x1b[6n'
const CURSOR_ANSWER = '\x1b[7;3R'
const BASHRC = '/home/user/.bashrc'
/** Asks the display for the cursor position, and gives up well before held typing would go out. */
const ASKING_BASHRC = String.raw`printf '\033[6n\n'
IFS= read -rs -t 10 -d R answer
echo "cursor ${'$'}{answer#*[}"
`
/** Dash edits no lines, so it never announces that it reads. */
const DASH_BASHRC = 'exec /bin/sh\n'

interface TypeAhead {
  readonly input: readonly string[]
  readonly until: string
  readonly query: string
  readonly answer: string
}

/** Opens a terminal as a window does and sends the input the moment its port exists. */
async function driveTerminal(s: Fixture, args: TypeAhead) {
  let output = ''
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const finished = Promise.withResolvers<void>()
  let reply: TerminalIo['reply'] | undefined
  let answered = false
  const callbacks = {
    title: 'Typeahead',
    bindReply: (send: TerminalIo['reply'] | undefined) => {
      reply = send
    },
    // This text consumer has no screen state to offer another tab.
    output: {
      applySize() {},
      serialize: () => undefined,
      write(bytes: Uint8Array) {
        output += decoder.decode(bytes, { stream: true })
        if (!answered && output.includes(args.query)) {
          if (!reply) throw new Error('Cursor query before the reply binding')
          answered = true
          void reply(encoder.encode(args.answer)).catch(finished.reject)
        }
        if (output.includes(args.until)) finished.resolve()
      },
    },
    onExited: () => finished.reject(new Error(`The shell exited after ${output}`)),
  }
  const port = await s.openExtraTerminal({ cols: 80, rows: 24 }, callbacks)
  if (!port) throw new Error('The terminal did not open')
  const before = port.io.readiness
  const sent = args.input.map((text) => port.io.send(encoder.encode(text)))
  const readiness = await port.io.ready
  await Promise.all(sent.concat(finished.promise))
  await port.close()
  if (reply) throw new Error('The closed terminal kept its reply binding')
  return { before, readiness, output }
}

async function typeAhead(page: Page, input: readonly string[]) {
  const session = await current(page)
  return session.evaluate(driveTerminal, {
    input,
    until: PRINTED,
    query: CURSOR_QUERY,
    answer: CURSOR_ANSWER,
  })
}

async function ran(page: Page) {
  const session = await current(page)
  return session.evaluate((s, path) => s.runtime.filesystem.readText(path), RAN)
}

function withoutPromptMarks(output: string): string {
  const [first = '', ...rest] = output.split(PROMPT_MARK)
  return first + rest.map((part) => part.slice(part.indexOf(BELL) + BELL.length)).join('')
}

/** The lines of `output`, without prompt marks, colours, bracketed paste and the like. */
function shown(output: string): string {
  const [first = '', ...rest] = withoutPromptMarks(output).split(CONTROL_SEQUENCE)
  const text = first + rest.map((part) => part.replace(/^[?\d;]*[A-Za-z]/, '')).join('')
  return text.replaceAll('\r', '')
}

/** What the terminal shows from its first byte until the command has printed its result. */
function shownUntilPrinted(output: string): string {
  return shown(output.slice(0, output.indexOf(PRINTED) + PRINTED.length))
}

async function writeBashrc(page: Page, text: string) {
  const session = await current(page)
  await session.evaluate((s, args) => s.runtime.filesystem.writeFile(args.path, args.text), {
    path: BASHRC,
    text,
  })
}

test('a command typed as soon as a terminal exists runs once, after the prompt', async ({
  page,
}) => {
  await openDesktop(page)
  const keys = Array.from(`${COMMAND}\r`)
  const { before, readiness, output } = await typeAhead(page, keys)
  expect(before).toBe(ShellReadiness.Starting)
  expect(readiness).toBe(ShellReadiness.Ready)
  expect(shownUntilPrinted(output)).toBe(`~ $ ${COMMAND}\n42\n`)
  expect(await ran(page)).toBe('run\n')
})

test('Ctrl+C before the prompt takes back what came first and nothing after it', async ({
  page,
}) => {
  await openDesktop(page)
  const keys = [`${TAKEN_BACK}\r`, CTRL_C, `${COMMAND}\r`]
  const { before, output } = await typeAhead(page, keys)
  expect(before).toBe(ShellReadiness.Starting)
  expect(shownUntilPrinted(output)).toBe(`~ $ ${COMMAND}\n42\n`)
  expect(await ran(page)).toBe('run\n')
})

test('a startup file gets the display’s answer while typing is held', async ({ page }) => {
  await openDesktop(page)
  await writeBashrc(page, ASKING_BASHRC)
  const { before, output } = await typeAhead(page, [`${COMMAND}\r`])
  expect(before).toBe(ShellReadiness.Starting)
  // The kernel may echo the answer first, as `read` turns echo off only after the query.
  expect(shownUntilPrinted(output)).toContain(`cursor 7;3\n~ $ ${COMMAND}\n42\n`)
  expect(await ran(page)).toBe('run\n')
})

/** Types on the real keyboard as soon as the session runs, before the console shell prompts. */
async function typeAtReady(page: Page) {
  await loaded(page)
  const session = await current(page)
  await session.evaluate(
    (s, phase) =>
      new Promise<void>((resolve) => {
        const poll = () => (s.state.phase === phase ? resolve() : setTimeout(poll))
        poll()
      }),
    Phase.Ready,
  )
  await page.keyboard.type(COMMAND)
  await page.keyboard.press('Enter')
}

test('typing on the console as soon as the session runs lands after its prompt', async ({
  page,
}) => {
  await navigate(page, shellUrl('/', ShellMode.Console))
  await typeAtReady(page)
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/\n42\n~ \$$/)
  const lines = (await screen(page)).split('\n')
  expect(lines.slice(-3)).toEqual([`~ $ ${COMMAND}`, '42', '~ $'])
  expect(lines.filter((line) => line.includes(COMMAND))).toHaveLength(1)
  expect(await ran(page)).toBe('run\n')
})

test('a shell without a line editor gets early typing once its prompt stands', async ({ page }) => {
  await openDesktop(page)
  await writeBashrc(page, DASH_BASHRC)
  const { before, readiness, output } = await typeAhead(page, [`${COMMAND}\r`])
  expect(before).toBe(ShellReadiness.Starting)
  expect(readiness).toBe(ShellReadiness.Ready)
  expect(shownUntilPrinted(output)).toBe(`$ ${COMMAND}\n42\n`)
  expect(await ran(page)).toBe('run\n')
})
