import { expect, test } from 'bun:test'
import {
  LINE_EDITOR_READS,
  ShellReadiness,
  type StartupOptions,
  type StartupWaits,
} from '../../src/session/shell-startup'
import { INPUT_CAPACITY, TerminalIo } from '../../src/session/terminal-io'
import { createMockBootedTerminal } from './fixture'

const CTRL_C = '\x03'
const PROMPT = '~ $ '
const QUICK = 5
/** A wait no test lives to see, so only what the test does can make the shell ready. */
const NEVER = 2 ** 31 - 1
const UNTIL_PROMPT: StartupWaits = { limitMs: NEVER, promptMs: NEVER }

const encode = (text: string) => new TextEncoder().encode(text)

/** One attached terminal and, in order, what it showed and what its program received. */
function attached(options: StartupOptions = { waits: UNTIL_PROMPT }) {
  const tty = createMockBootedTerminal('/dev/pts/1', 1)
  const events: string[] = []
  const write = tty.terminal.write.bind(tty.terminal)
  tty.terminal.write = (bytes) => {
    events.push(`in:${new TextDecoder().decode(bytes)}`)
    return write(bytes)
  }
  const io = new TerminalIo(undefined, options)
  io.output = (bytes) => {
    events.push(`out:${new TextDecoder().decode(bytes)}`)
  }
  io.attach(tty.terminal)
  return { io, tty, events, show: (text: string) => tty.pushOutput(encode(text)) }
}

const prompt = `${LINE_EDITOR_READS}${PROMPT}`

/** Everything queued before this call has run. */
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

test('input sent before the prompt reaches the shell once, in order, after it', async () => {
  const { io, events, show } = attached()
  const early = ['pwd', '\r', 'ls\r'].map((text) => io.send(encode(text)))
  show('Waffle OS\r\n')
  await settled()
  expect(io.readiness).toBe(ShellReadiness.Starting)
  expect(events).toEqual(['out:Waffle OS\r\n'])

  show(prompt)
  expect(await io.ready).toBe(ShellReadiness.Ready)
  const late = io.send(encode('date\r'))
  await Promise.all(early.concat(late))
  expect(io.readiness).toBe(ShellReadiness.Ready)
  expect(events).toEqual([
    'out:Waffle OS\r\n',
    `out:${prompt}`,
    'in:pwd',
    'in:\r',
    'in:ls\r',
    'in:date\r',
  ])
})

test('a line editor whose announcement is split across output chunks is still seen', async () => {
  const { io, show } = attached()
  for (const part of ['\x1b[?20', '04', `h${PROMPT}`]) show(part)
  expect(await io.ready).toBe(ShellReadiness.Ready)
})

test('held bytes are a copy: the sender may reuse its buffer', async () => {
  const { io, events, show } = attached()
  const buffer = encode('ls')
  const sent = io.send(buffer)
  buffer.fill(0)
  show(prompt)
  await sent
  expect(events.at(-1)).toBe('in:ls')
})

test('held input keeps to the input capacity, and what was held still arrives', async () => {
  const { io, tty, show } = attached()
  const first = io.send(new Uint8Array(INPUT_CAPACITY - 1))
  await expect(io.send(new Uint8Array(2))).rejects.toThrow('Input queue full')
  const last = io.send(new Uint8Array(1))
  await expect(io.send(new Uint8Array(1))).rejects.toThrow('Input queue full')

  show(prompt)
  await Promise.all([first, last])
  expect(tty.writes.map((bytes) => bytes.length)).toEqual([INPUT_CAPACITY - 1, 1])
  await io.send(new Uint8Array(INPUT_CAPACITY))
})

test('Ctrl+C discards the input held before it and reaches the shell at its prompt', async () => {
  const { io, events, show } = attached()
  const taken = [io.send(encode('rm -r work\r')), io.send(encode(`more${CTRL_C}echo`))]
  // The discarded command settles at once; the capacity it took is free again.
  await taken[0]
  const next = io.send(encode(' kept\r'))
  await settled()
  expect(events).toEqual([])

  show(prompt)
  await Promise.all(taken.concat(next))
  expect(events).toEqual([`out:${prompt}`, `in:${CTRL_C}echo`, 'in: kept\r'])
})

test('Ctrl+C frees the capacity of the input it discards', async () => {
  const { io } = attached()
  void io.send(new Uint8Array(INPUT_CAPACITY))
  void io.send(encode(CTRL_C))
  const sent = io.send(new Uint8Array(INPUT_CAPACITY - 1))
  await io.closeAndDrain()
  await sent
})

/** Makes the terminal take `step` bytes at a time, and none until the returned call runs. */
function blocked({ terminal }: ReturnType<typeof createMockBootedTerminal>, step: number) {
  const gate = Promise.withResolvers<void>()
  const write = terminal.write.bind(terminal)
  let open = false
  terminal.write = (bytes) => (open ? write(bytes.subarray(0, step)) : 0)
  terminal.writable = () => gate.promise
  return () => {
    open = true
    gate.resolve()
  }
}

const QUERY = '\x1b[6n\r\n'
const ANSWER = '\x1b[1;1R'
const REPLY_BYTES = 10

test('a reply reaches a starting program at once, ahead of held typing', async () => {
  const { io, events, show } = attached()
  const typed = io.send(encode('ls\r'))
  show(QUERY)
  await io.reply(encode(ANSWER))
  expect(io.readiness).toBe(ShellReadiness.Starting)
  expect(events.filter((event) => event.startsWith('in:'))).toEqual([`in:${ANSWER}`])

  show(prompt)
  await typed
  expect(events.filter((event) => event.startsWith('in:'))).toEqual([`in:${ANSWER}`, 'in:ls\r'])
})

test('a reply being written keeps its share of the capacity when Ctrl+C discards', async () => {
  const { io, tty } = attached()
  const unblock = blocked(tty, INPUT_CAPACITY)
  const reply = io.reply(new Uint8Array(REPLY_BYTES))
  await expect(io.reply(new Uint8Array(INPUT_CAPACITY))).rejects.toThrow('Input queue full')
  void io.send(new Uint8Array(INPUT_CAPACITY - REPLY_BYTES))
  void io.send(encode(CTRL_C))
  const room = INPUT_CAPACITY - REPLY_BYTES - CTRL_C.length
  await expect(io.send(new Uint8Array(room + 1))).rejects.toThrow('Input queue full')
  const sent = io.send(new Uint8Array(room))
  unblock()
  await reply
  expect(tty.writes.map((bytes) => bytes.length)).toEqual([REPLY_BYTES])
  await io.closeAndDrain()
  await sent
})

test('a reply being written keeps its share of the capacity when the hold ends', async () => {
  const { io, tty, show } = attached()
  const unblock = blocked(tty, INPUT_CAPACITY)
  const reply = io.reply(new Uint8Array(REPLY_BYTES))
  const typed = io.send(new Uint8Array(1))
  show(prompt)
  expect(await io.ready).toBe(ShellReadiness.Ready)
  const room = INPUT_CAPACITY - REPLY_BYTES - 1
  await expect(io.send(new Uint8Array(room + 1))).rejects.toThrow('Input queue full')
  const rest = io.send(new Uint8Array(room))
  unblock()
  await Promise.all([reply, typed, rest])
  expect(tty.writes.map((bytes) => bytes.length)).toEqual([REPLY_BYTES, 1, room])
  await io.send(new Uint8Array(INPUT_CAPACITY))
})

test('a reply waits its turn behind input that is partly written', async () => {
  const { io, tty, show } = attached()
  const unblock = blocked(tty, 2)
  show(prompt)
  expect(await io.ready).toBe(ShellReadiness.Ready)
  const written = [io.send(encode('abcde')), io.reply(encode('XYZ')), io.send(encode('fg'))]
  unblock()
  await Promise.all(written)
  expect(tty.writes.map((bytes) => new TextDecoder().decode(bytes)).join('')).toBe('abcdeXYZfg')
})

for (const [name, end] of [
  ['closed at once', (io: TerminalIo) => io.closeImmediate()],
  ['drained and closed', (io: TerminalIo) => io.closeAndDrain()],
  ['told to take no more input', async (io: TerminalIo) => io.stopInput()],
] as const) {
  test(`a terminal ${name} before its prompt ends and drops held input`, async () => {
    const { io, events, show } = attached()
    const { ready } = io
    const sent = io.send(encode('ls\r'))
    const ending = end(io)
    expect(io.readiness).toBe(ShellReadiness.Ended)
    expect(await ready).toBe(ShellReadiness.Ended)
    await sent
    show(prompt)
    await ending
    await io.send(encode('pwd\r'))
    await io.reply(encode(ANSWER))
    await settled()
    expect(events.filter((event) => event.startsWith('in:'))).toEqual([])
  })
}

test('a failing output sink ends the shell signal and settles held input', async () => {
  const { io, show } = attached()
  io.output = async () => {
    throw new Error('sink exploded')
  }
  const sent = io.send(encode('ls\r'))
  show('x')
  expect(await io.ready).toBe(ShellReadiness.Ended)
  await sent
})

test('a terminal that is not attached is ended, and a new attachment starts over', async () => {
  const { io, show } = attached()
  show(prompt)
  expect(await io.ready).toBe(ShellReadiness.Ready)
  await io.closeAndDrain()
  expect(io.readiness).toBe(ShellReadiness.Ended)
  expect(await io.ready).toBe(ShellReadiness.Ended)

  const next = createMockBootedTerminal('/dev/pts/1', 2)
  io.attach(next.terminal)
  expect(io.readiness).toBe(ShellReadiness.Starting)
  const sent = io.send(encode('ls\r'))
  await settled()
  expect(next.writes).toEqual([])
  next.pushOutput(encode(prompt))
  await sent
  expect(next.writes).toEqual([encode('ls\r')])
  await io.closeAndDrain()
})

test('a shell with no line editor is ready once its prompt stands', async () => {
  const { io, events, show } = attached({ waits: { limitMs: NEVER, promptMs: QUICK } })
  const sent = io.send(encode('ls\r'))
  show('Welcome\r\n')
  show('$ ')
  expect(await io.ready).toBe(ShellReadiness.Ready)
  await sent
  expect(events).toEqual(['out:Welcome\r\n', 'out:$ ', 'in:ls\r'])
})

test('finished lines are not a prompt, however long they stand', async () => {
  const { io, show } = attached({ waits: { limitMs: NEVER, promptMs: QUICK } })
  show('Loading')
  show(' profile\r\n')
  await new Promise((resolve) => setTimeout(resolve, QUICK * 10))
  expect(io.readiness).toBe(ShellReadiness.Starting)
  await io.closeAndDrain()
})

test('a program that never prompts still gets the input in the end', async () => {
  const { io, events } = attached({ waits: { limitMs: QUICK, promptMs: NEVER } })
  const sent = io.send(encode(`ls\r${CTRL_C}`))
  expect(await io.ready).toBe(ShellReadiness.Ready)
  await sent
  expect(events).toEqual([`in:${CTRL_C}`])
})

test('no wait runs out while the storage is parked', async () => {
  let parked = true
  const { io, tty, show } = attached({
    waits: { limitMs: QUICK, promptMs: QUICK },
    parked: () => parked,
  })
  const sent = io.send(encode('ls\r'))
  show('$ ')
  await new Promise((resolve) => setTimeout(resolve, QUICK * 10))
  expect(io.readiness).toBe(ShellReadiness.Starting)
  expect(tty.writes).toEqual([])

  parked = false
  expect(await io.ready).toBe(ShellReadiness.Ready)
  await sent
  expect(tty.writes).toEqual([encode('ls\r')])
})
