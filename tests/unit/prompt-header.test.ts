import { afterEach, expect, test } from 'bun:test'
import { TerminalSession } from 'ghostty-webgpu/core'
import {
  ERROR_MARK,
  INPUT_MARK,
  PROMPT_MARK,
  type PromptRequest,
} from '../../src/session/terminals/prompt'
import { PromptReader } from '../../src/session/terminals/prompt-reader'
import { PromptHeader } from '../../src/terminal/prompt'

const encoder = new TextEncoder()
const prompt = (folder: string, path = folder, mark: string = INPUT_MARK) =>
  `\x1b]${PROMPT_MARK}'/home/user/${path}'\x07\r\n\x1b[1;38;5;4m~/${folder} ${mark}\x1b[0m\x1b]133;B\x07 `

const sessions: TerminalSession[] = []
afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose()
})

async function setup() {
  const terminal = await TerminalSession.create()
  sessions.push(terminal)
  terminal.resize({ columns: 32, rows: 6 })
  const requests: PromptRequest[] = []
  const display = new PromptHeader(terminal)
  const header = new PromptReader((request) => requests.push(request))
  const write = (text: string | Uint8Array) => {
    const bytes = typeof text === 'string' ? encoder.encode(text) : text
    terminal.write(display.prepare(bytes))
    header.written(bytes, display)
    display.paint()
  }
  const lines = () => terminal.readLines(0, terminal.lineCount()).map((line) => line.text)
  return { terminal, requests, display, header, write, lines }
}

test('late Git details keep the editable cells, error mark and mid-line caret together', async () => {
  const { terminal, requests, write, lines, display } = await setup()
  for (const byte of encoder.encode(prompt('repo', 'repo', ERROR_MARK))) write(Uint8Array.of(byte))
  write('echo 界aa')
  write('\x1b[2D')
  const cursor = terminal.geometry().cursor
  const request = requests[0]!
  expect(request.cwd).toBe('/home/user/repo')
  request.update('repo main ')
  request.update('repo \x1b[3;38;5;5mmain\x1b[0m ? ')
  expect(lines()[1]).toBe('repo main ? ✗ echo 界aa')
  write('\x1b[@X')
  expect(lines()[1]).toBe('repo main ? ✗ echo 界Xaa')
  display.restore()
  expect(lines()[1]).toBe('~/repo ✗ echo 界Xaa')
  expect(terminal.geometry().cursor.x).toBe(cursor.x + 1)
})

const PASTE_OFF = '\x1b[?2004l\r'
const PASTE_ON = '\x1b[?2004h'
test.each([
  { chunks: ['\r\n', PASTE_OFF, 'output'], suffix: '' },
  { chunks: ['\r\n\x1b]133;C\x07output'], suffix: '' },
  { chunks: ['\r', '\n', PASTE_OFF, 'output'], suffix: '' },
  { chunks: ['!\r\n' + PASTE_OFF + 'output'], suffix: '!' },
  { chunks: ['^C\r\n', PASTE_OFF, 'output'], suffix: '^C' },
  { chunks: ['^C', PASTE_OFF, PASTE_ON, PASTE_OFF, '\r\noutput'], suffix: '^C' },
  { chunks: ['^C' + PASTE_OFF + PASTE_ON + PASTE_OFF + '\r\noutput'], suffix: '^C' },
])(
  'accepting an edit keeps the decorated command in history with %j',
  async ({ chunks, suffix }) => {
    const { requests, write, lines } = await setup()
    write(prompt('repo'))
    write('echo pear')
    requests[0]!.update('repo main ')
    for (const chunk of chunks) write(chunk)
    expect(lines()[1]).toBe('repo main ❯ echo pear' + suffix)
    expect(lines()[2]).toBe('output')
    expect(requests[0]!.signal.aborted).toBe(true)
  },
)

test('a shorter repository label reverses cleanly for an edit or a resize', async () => {
  const { terminal, requests, write, lines, display } = await setup()
  write(
    '\x1b]' + PROMPT_MARK + "'/home/user/longpath/repo'\x07\r\n…/longpath/repo ❯\x1b]133;B\x07 ",
  )
  write('echo pear')
  const cursor = terminal.geometry().cursor
  requests[0]!.update('repo a ')
  expect(lines()[1]).toBe('repo a ❯ echo pear')
  display.restore()
  expect(lines()[1]).toBe('…/longpath/repo ❯ echo pear')
  expect(terminal.geometry().cursor).toEqual(cursor)
  terminal.resize({ columns: 29 })
  display.paint()
  write('s')
  expect(lines()[1]).toBe('repo a ❯ echo pears')
})

test('a new prompt, command, partial escape or teardown retires late work', async () => {
  const { header, requests, write, lines } = await setup()
  write(prompt('a'))
  write('\r\n' + prompt('b'))
  expect(requests[0]!.signal.aborted).toBe(true)
  write('\x1b[')
  requests[1]!.update('late')
  write('31m')
  expect(requests[1]!.signal.aborted).toBe(true)
  write('\r\n' + prompt('c'))
  write('\r\n\x1b]133;C\x07')
  expect(requests[2]!.signal.aborted).toBe(true)
  write(prompt('d'))
  header.clear()
  requests[3]!.update('late')
  expect(lines().join('')).not.toContain('late')
})

test('only literal paths and printable styled text reach the prompt', async () => {
  const { requests, write, lines } = await setup()
  write(prompt("a'b", "a'\\''b"))
  const request = requests[0]!
  expect(request.cwd).toBe("/home/user/a'b")
  request.update('a\x1b[2J')
  expect(lines()[1]).toBe("~/a'b ❯")
  request.update('$(echo literal) `false` ')
  expect(lines()[1]).toBe('$(echo literal) `false` ❯')
  write('\r\n' + prompt('x', "a'b"))
  expect(requests).toHaveLength(1)
})

test('a split UTF-8 path works but split output cannot be interrupted', async () => {
  const { requests, write, lines } = await setup()
  for (const byte of encoder.encode(prompt('café'))) write(Uint8Array.of(byte))
  const request = requests[0]!
  expect(request.cwd).toBe('/home/user/café')
  request.update('café main ')
  expect(lines()[1]).toBe('café main ❯')
  write(encoder.encode('€').slice(0, 1))
  request.update('unsafe')
  expect(request.signal.aborted).toBe(true)
  expect(lines()[1]).toBe('~/café ❯')
})

test('ordinary typing keeps the decorated grid until Readline moves the caret', async () => {
  const { terminal, requests, write, lines } = await setup()
  write(prompt('repo'))
  requests[0]!.update('repo main ')
  const before = terminal.revision
  write('echo pear')
  expect(terminal.revision).toBe(before + 1)
  write('\x1b[2D')
  write('X')
  expect(lines()[1]).toBe('repo main ❯ echo peXr')
})

test('an edit that outgrows the line keeps the Bash prompt even after deleting', async () => {
  const { requests, write, lines } = await setup()
  write(prompt('repo'))
  requests[0]!.update('repo main ')
  write('x'.repeat(21))
  expect(lines()[1]).toBe('~/repo ❯ ' + 'x'.repeat(21))
  write('\x1b[8D\x1b[K')
  requests[0]!.update('repo main ? ')
  expect(lines()[1]).toBe('~/repo ❯ ' + 'x'.repeat(13))
})

test.each(['x'.repeat(23), 'x'.repeat(35), '\rchanged'])(
  'a pending wrap, wrapped edit or overwritten row prevents a stale repaint with %j',
  async (input) => {
    const { terminal, requests, write, lines } = await setup()
    write(prompt('repo'))
    write(input)
    const before = lines()
    const cursor = terminal.geometry().cursor
    requests[0]!.update('repo main ')
    expect(lines()).toEqual(before)
    expect(terminal.geometry().cursor).toEqual(cursor)
  },
)

test('a full Readline repaint reuses the live result', async () => {
  const { requests, write, lines } = await setup()
  write(prompt('repo'))
  requests[0]!.update('repo main ')
  write('echo fruit')
  write('\r\x1b[K' + prompt('repo').split('\n')[1] + 'echo fruit')
  expect(requests).toHaveLength(1)
  requests[0]!.update('repo main ? ')
  expect(lines()[1]).toBe('repo main ? ❯ echo fruit')
  write('\r\n' + prompt('repo'))
  expect(requests).toHaveLength(2)
  expect(requests[0]!.signal.aborted).toBe(true)
})

test.each(['\x1b[2;6r\x1b[?6h', '\x1b[2;6r', '\x1b[?6h'])(
  'a scroll region preserves the command and caret with %j',
  async (modes) => {
    const { terminal, requests, write, lines } = await setup()
    write(modes)
    write(prompt('orchard'))
    write('echo pear')
    write('\x1b[2D')
    const cursor = terminal.geometry().cursor
    requests[0]!.update('orchard apples ')
    write('\x1b[@X')
    expect(lines()[cursor.y]).toBe('orchard apples ❯ echo peXar')
  },
)

test('a narrow right margin cannot wrap prompt details onto the edit', async () => {
  const { terminal, requests, write, lines } = await setup()
  write('\x1b[?69h\x1b[1;18s\x1b[2;6r\x1b[?6h')
  write(prompt('orchard'))
  write('pear')
  const before = lines()
  const cursor = terminal.geometry().cursor
  requests[0]!.update('orchard apples ')
  expect(lines()).toEqual(before)
  expect(terminal.geometry().cursor).toEqual(cursor)
})

test('a coloured command split inside a character cannot hide the next prompt', async () => {
  const { requests, write } = await setup()
  const output = encoder.encode('\x1b[31mé')
  write(output.slice(0, -1))
  write(output.slice(-1))
  write('\r\n' + prompt('repo'))
  expect(requests[0]?.cwd).toBe('/home/user/repo')
})

test('a cursor restored above the scroll region stays there during a Git update', async () => {
  const { terminal, requests, write, lines } = await setup()
  write('\x1b[?6h\x1b7\x1b[5;6r\x1b8')
  write(prompt('repo'))
  write('echo pear')
  const cursor = terminal.geometry().cursor
  requests[0]!.update('repo main ')
  expect(lines()[cursor.y]).toBe('repo main ❯ echo pear')
  expect(terminal.geometry().cursor.y).toBe(cursor.y)
})

test.each([
  { chunks: ['echo "one\r\n\rtwo"'] },
  { chunks: ['echo "one', '\r\n', '\rtwo"'] },
  { chunks: ['echo "one\r', '\n', '\rtwo"'] },
])('recalled lines keep Readline columns across %j', async ({ chunks }) => {
  const { requests, write, lines } = await setup()
  write(prompt('repo'))
  requests[0]!.update('repo main ')
  for (const chunk of chunks) write(chunk)
  expect(lines().slice(1, 3)).toEqual(['~/repo ❯ echo "one', 'two"'])
  write('\x1b[A\r\x1b[9C\x1b[@X')
  expect(lines()[1]).toBe('~/repo ❯ Xecho "one')
})

test('a completion list and redraw reuse the live branch without another repository read', async () => {
  const { requests, write, lines } = await setup()
  write(prompt('repo'))
  requests[0]!.update('repo main ')
  write('cd src')
  write('\x07')
  write('\r\nsrc1/  src2/\r\n')
  write('\x1b]133;P;k=i\x07~/repo ❯\x1b]133;B\x07 cd src')
  expect(lines()[3]).toBe('repo main ❯ cd src')
  expect(requests).toHaveLength(1)
  requests[0]!.update('repo main ? ')
  expect(lines()[3]).toBe('repo main ? ❯ cd src')
})
