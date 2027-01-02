import { afterEach, expect, test } from 'bun:test'
import { TerminalSession } from 'ghostty-webgpu/core'
import { INPUT_MARK, PROMPT_MARK, type PromptRequest } from '../../src/session/terminals/prompt'
import { PromptReader } from '../../src/session/terminals/prompt-reader'
import { PromptHeader } from '../../src/terminal/prompt'

const encoder = new TextEncoder()
const prompt = (folder: string, path = folder) =>
  '~/' +
  folder +
  '\x1b]' +
  PROMPT_MARK +
  "'/home/user/" +
  path +
  "'\x07\r\n" +
  INPUT_MARK +
  '\x1b]133;B\x07 '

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
  const write = (text: string) => {
    terminal.write(text)
    header.written(encoder.encode(text), display)
  }
  const lines = () => terminal.readLines(0, terminal.lineCount()).map((line) => line.text)
  return { terminal, requests, header, write, lines }
}

test('late Git and tool details preserve a wrapped edit and its mid-line cursor', async () => {
  const { terminal, requests, write, lines } = await setup()
  const initial = prompt('repo')
  for (const char of initial) write(char)
  write('echo ' + 'a'.repeat(38))
  write('\x1b[3D')
  const cursor = terminal.geometry().cursor
  const before = lines().slice(1)
  const request = requests[0]!
  expect(request.cwd).toBe('/home/user/repo')
  request.update('repo on main')
  request.update('repo on \x1b[35mmain\x1b[0m [!?] Python v3.15')
  expect(lines()[0]).toBe('repo on main [!?] Python v3.15')
  expect(lines().slice(1)).toEqual(before)
  expect(terminal.geometry().cursor).toEqual(cursor)
  write('X')
  expect(lines()[2]).toContain('Xaa')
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

test('only literal paths and printable styled text reach the folder row', async () => {
  const { requests, write, lines } = await setup()
  write(prompt("a'b", "a'\\''b"))
  const request = requests[0]!
  expect(request.cwd).toBe("/home/user/a'b")
  request.update('a\x1b[2J')
  expect(lines()[0]).toBe("~/a'b")
  request.update('$(echo literal) on `false`')
  expect(lines()[0]).toBe('$(echo literal) on `false`')
  write('\r\n' + prompt('x', "a'b"))
  expect(requests).toHaveLength(1)
})

test('a split UTF-8 path works but split output cannot be interrupted', async () => {
  const { header, terminal, requests, lines } = await setup()
  const display = new PromptHeader(terminal)
  for (const byte of encoder.encode(prompt('café'))) {
    const part = Uint8Array.of(byte)
    terminal.write(part)
    header.written(part, display)
  }
  const request = requests[0]!
  expect(request.cwd).toBe('/home/user/café')
  request.update('café on main')
  expect(lines()[0]).toBe('café on main')
  const split = encoder.encode('€').slice(0, 1)
  terminal.write(split)
  header.written(split, display)
  request.update('unsafe')
  expect(request.signal.aborted).toBe(true)
  expect(lines()[0]).toBe('café on main')
})

test('a resized prompt clips wide text without wrapping or moving the caret', async () => {
  const { terminal, requests, write, lines } = await setup()
  write(prompt('repo'))
  write('echo pear')
  terminal.resize({ columns: 16 })
  const before = terminal.geometry().cursor
  requests[0]!.update('repo on ' + '界'.repeat(10))
  expect(lines()[0]).toBe('repo on 界界界…')
  expect(lines()[1]).toBe('❯ echo pear')
  expect(terminal.geometry().cursor).toEqual(before)
})

test('a pending wrap or an overwritten row prevents a stale repaint', async () => {
  const { terminal, requests, write, lines } = await setup()
  write(prompt('repo'))
  write('x'.repeat(30))
  expect(terminal.geometry().cursor.pendingWrap).toBe(true)
  requests[0]!.update('unsafe')
  expect(lines()[0]).toBe('~/repo')
  terminal.write('\x1b[1;1Hchanged\x1b[2;3H')
  requests[0]!.update('unsafe')
  expect(lines()[0]).toBe('changed')
})

test('a coloured command split inside a character cannot hide the next prompt', async () => {
  const { header, terminal, requests, write } = await setup()
  const display = new PromptHeader(terminal)
  const output = encoder.encode('\x1b[31mé')
  for (const chunk of [output.slice(0, -1), output.slice(-1)]) {
    terminal.write(chunk)
    header.written(chunk, display)
  }
  write('\r\n' + prompt('repo'))
  expect(requests[0]?.cwd).toBe('/home/user/repo')
})

test('Readline repainting its last row reuses the live result during resize', async () => {
  const { requests, write, lines, terminal } = await setup()
  write(prompt('repo'))
  requests[0]!.update('repo on main')
  write('echo fruit')
  terminal.resize({ columns: 28 })
  write('\r\x1b[K\x1b[1;32m' + prompt('repo').split('\n')[1] + 'echo fruit')
  expect(requests).toHaveLength(1)
  requests[0]!.update('repo on main [!?]')
  expect(lines().slice(0, 2)).toEqual(['repo on main [!?]', '❯ echo fruit'])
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
    const before = lines()
    const row = before.indexOf('~/orchard')
    requests[0]!.update('orchard on ⎇ apples')
    expect(lines()).toEqual(before.with(row, 'orchard on ⎇ apples'))
    expect(terminal.geometry().cursor).toEqual(cursor)
    write('X')
    expect(lines()[cursor.y]).toBe('❯ echo peXr')
    write('\x1b[H')
    expect(terminal.geometry().cursor.y).toBe(row)
  },
)

test('a narrow right margin cannot wrap prompt details onto the edit', async () => {
  const { terminal, requests, write, lines } = await setup()
  write('\x1b[?69h\x1b[1;14s\x1b[2;6r\x1b[?6h')
  write(prompt('orchard'))
  write('echo pear')
  const before = lines()
  const cursor = terminal.geometry().cursor
  requests[0]!.update('orchard on ⎇ apples')
  expect(lines()).toEqual(before)
  expect(terminal.geometry().cursor).toEqual(cursor)
})

test('a saved cursor restored above the scroll region remains there after a repaint', async () => {
  const { terminal, requests, write, lines } = await setup()
  write('\x1b[?6h\x1b7\x1b[5;6r\x1b8')
  write(prompt('repo'))
  write('echo pear')
  const before = lines()
  const cursor = terminal.geometry().cursor
  requests[0]!.update('repo on main')
  expect(lines()).toEqual(before.with(0, 'repo on main'))
  expect(terminal.geometry().cursor).toEqual(cursor)
})
