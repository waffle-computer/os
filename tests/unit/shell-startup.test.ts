import { shareTerminal } from '@waffle-os/runtime/workspaces'
import { afterEach, expect, jest, mock, test } from 'bun:test'
import {
  LINE_EDITOR_READS,
  ShellReadiness,
  ShellStartup,
  type StartupOptions,
  type StartupWaits,
} from '../../src/session/shell-startup'
import { INPUT_CAPACITY, TerminalIo } from '../../src/session/terminal-io'
import { createMockBootedTerminal } from './fixture'
import { localDisplay, TEXT_FORMAT } from './fixtures/terminal-display'

const CTRL_C = '\x03'
const PROMPT = '~ $ '
const PROMPT_MARK = '\x1b]133;A;redraw=0\x07'
const QUICK = 5
/** A wait no test lives to see, so only what the test does can make the shell ready. */
const NEVER = 2 ** 31 - 1
const UNTIL_PROMPT: StartupWaits = { limitMs: NEVER, promptMs: NEVER }

afterEach(() => {
  jest.useRealTimers()
})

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
  const output = localDisplay((bytes) => {
    events.push(`out:${new TextDecoder().decode(bytes)}`)
  })
  io.output = output
  io.attach(shareTerminal(tty.terminal, { checkpoint: io.checkpoint(TEXT_FORMAT) }).local)
  return { io, tty, output, events, show: (text: string) => tty.pushOutput(encode(text)) }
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

test('Ctrl+C discards the input held before it, and is spent once the shell prompts', async () => {
  const { io, events, show } = attached()
  const taken = [io.send(encode('rm -r work\r')), io.send(encode(`more${CTRL_C}echo`))]
  // The discarded command settles at once; the capacity it took is free again.
  await taken[0]
  const next = io.send(encode(' kept\r'))
  await settled()
  expect(events).toEqual([])

  show(prompt)
  await Promise.all(taken.concat(next))
  expect(events).toEqual([`out:${prompt}`, 'in:echo', 'in: kept\r'])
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

test('a full hold leaves replies their own room, which has a limit too', async () => {
  const { io, tty, show } = attached()
  const typed = io.send(new Uint8Array(INPUT_CAPACITY))
  const unblock = blocked(tty, INPUT_CAPACITY)
  const replies = [REPLY_BYTES, INPUT_CAPACITY - REPLY_BYTES].map((size) =>
    io.reply(new Uint8Array(size)),
  )
  await expect(io.reply(new Uint8Array(1))).rejects.toThrow('Reply queue full')
  await expect(io.send(new Uint8Array(1))).rejects.toThrow('Input queue full')
  unblock()
  await Promise.all(replies)
  await io.reply(new Uint8Array(1))
  expect(io.readiness).toBe(ShellReadiness.Starting)

  show(prompt)
  await typed
  expect(tty.writes.map((bytes) => bytes.length)).toEqual([
    REPLY_BYTES,
    INPUT_CAPACITY - REPLY_BYTES,
    1,
    INPUT_CAPACITY,
  ])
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

test('a ready terminal told to take no more input says it ended and drops input', async () => {
  const { io, events, show } = attached()
  show(prompt)
  expect(await io.ready).toBe(ShellReadiness.Ready)
  io.stopInput()
  expect(io.readiness).toBe(ShellReadiness.Ended)
  await io.send(encode('ls\r'))
  await io.reply(encode(ANSWER))
  expect(events).toEqual([`out:${prompt}`])
})

test('a terminal whose output ends before a prompt ends and drops held input', async () => {
  const { io, tty } = attached()
  const sent = io.send(encode('ls\r'))
  tty.terminal.close()
  expect(await io.ready).toBe(ShellReadiness.Ended)
  await sent
  expect(tty.writes).toEqual([])
})

test('the prompt counts only once the display has taken it', async () => {
  const { io, tty, show, output } = attached()
  const asked = Promise.withResolvers<void>()
  const taken = Promise.withResolvers<void>()
  output.write = () => {
    asked.resolve()
    return taken.promise
  }
  const sent = io.send(encode('ls\r'))
  show(prompt)
  await asked.promise
  await settled()
  expect(io.readiness).toBe(ShellReadiness.Starting)
  expect(tty.writes).toEqual([])

  taken.resolve()
  await sent
  expect(tty.writes).toEqual([encode('ls\r')])
})

test('a failing output sink ends the shell signal and settles held input', async () => {
  const { io, show, output } = attached()
  output.write = async () => {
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
  io.attach(shareTerminal(next.terminal, { checkpoint: io.checkpoint(TEXT_FORMAT) }).local)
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

const WAITS: StartupWaits = { limitMs: 1_000, promptMs: 400 }

test('a silent program gets typing and Ctrl+C once, then its line editor signals Ready', async () => {
  jest.useFakeTimers()
  const { io, events, show } = attached({ waits: WAITS })
  const { ready } = io
  const sent = io.send(encode(`ls\r${CTRL_C}pwd\r`))
  jest.advanceTimersByTime(WAITS.limitMs - 1)
  expect(events).toEqual([])
  jest.advanceTimersByTime(1)
  await sent
  await io.send(encode('date\r'))
  expect(events).toEqual([`in:${CTRL_C}pwd\r`, 'in:date\r'])
  expect(io.readiness).toBe(ShellReadiness.Starting)
  expect(await Promise.race([ready, Promise.resolve()])).toBeUndefined()

  show(prompt)
  expect(await ready).toBe(ShellReadiness.Ready)
  await io.send(encode('id\r'))
  expect(events).toEqual([`in:${CTRL_C}pwd\r`, 'in:date\r', `out:${prompt}`, 'in:id\r'])
  await io.closeAndDrain()
})

/** One program's startup on a clock the test moves. */
function starting() {
  jest.useFakeTimers()
  let parked = false
  const release = mock(() => {})
  const startup = new ShellStartup({ waits: WAITS, parked: () => parked }, release)
  return {
    startup,
    release,
    show: (text: string) => startup.observe(encode(text)),
    park(next: boolean) {
      parked = next
      startup.parkedChanged()
    },
  }
}

for (const { name, output, wait, expected } of [
  { name: 'a standing prompt', output: '$ ', wait: WAITS.promptMs, expected: ShellReadiness.Ready },
  {
    name: 'the input deadline after a finished line',
    output: 'Loading\r\n',
    wait: WAITS.limitMs,
    expected: ShellReadiness.Starting,
  },
]) {
  test(`time spent parked does not count towards ${name}`, () => {
    const { startup, show, park, release } = starting()
    show(output)
    jest.advanceTimersByTime(50)
    for (const parkedFor of [wait - 60, wait * 10]) {
      park(true)
      jest.advanceTimersByTime(parkedFor)
      expect(startup.readiness).toBe(ShellReadiness.Starting)
      park(false)
      jest.advanceTimersByTime(20)
    }
    jest.advanceTimersByTime(wait - 91)
    expect(startup.readiness).toBe(ShellReadiness.Starting)
    expect(release).not.toHaveBeenCalled()
    jest.advanceTimersByTime(2)
    expect(release).toHaveBeenCalledTimes(1)
    expect(startup.readiness).toBe(expected)
  })
}

test('a plain prompt keeps its own wait across the typing deadline and parking', async () => {
  const { startup, show, park, release } = starting()
  jest.advanceTimersByTime(WAITS.limitMs - 1)
  show(PROMPT)
  jest.advanceTimersByTime(1)
  expect(release).toHaveBeenCalledTimes(1)
  expect(startup.readiness).toBe(ShellReadiness.Starting)
  park(true)
  jest.advanceTimersByTime(WAITS.limitMs)
  park(false)
  jest.advanceTimersByTime(WAITS.promptMs - 2)
  expect(startup.readiness).toBe(ShellReadiness.Starting)
  jest.advanceTimersByTime(1)
  expect(await startup.ready).toBe(ShellReadiness.Ready)
  expect(release).toHaveBeenCalledTimes(1)
})

test('output shown while parked starts its wait when the storage is back', () => {
  const { startup, show, park } = starting()
  park(true)
  show('$ ')
  jest.advanceTimersByTime(WAITS.promptMs * 10)
  expect(startup.readiness).toBe(ShellReadiness.Starting)
  park(false)
  jest.advanceTimersByTime(WAITS.promptMs - 1)
  expect(startup.readiness).toBe(ShellReadiness.Starting)
  jest.advanceTimersByTime(1)
  expect(startup.readiness).toBe(ShellReadiness.Ready)
})

test('no wait starts again once the program is ready or gone', () => {
  for (const finish of [
    ({ show }: ReturnType<typeof starting>) => show(LINE_EDITOR_READS),
    ({ startup }: ReturnType<typeof starting>) => startup.end(),
  ]) {
    const program = starting()
    program.show('$ ')
    expect(jest.getTimerCount()).toBe(2)
    finish(program)
    program.park(true)
    program.park(false)
    expect(jest.getTimerCount()).toBe(0)
  }
})

for (const { name, chunks, prompt: isPrompt } of [
  { name: 'a colour reset after a line', chunks: ['Welcome\r\n\x1b[0m'], prompt: false },
  { name: 'a charset and colour reset', chunks: ['Welcome\r\n\x1b(B\x1b[m'], prompt: false },
  { name: 'a reset split across chunks', chunks: ['Hi\r\n\x1b', '[0', 'm'], prompt: false },
  { name: 'a coloured prompt', chunks: ['Hi\r\n\x1b[36m', '$', '\x1b[0m '], prompt: true },
  { name: 'a prompt followed by a reset', chunks: ['$ ', '\x1b[0m'], prompt: true },
  { name: 'a prompt mark', chunks: [`Hi\r\n${PROMPT_MARK}`], prompt: false },
  { name: 'a mark that ends in ESC \\', chunks: ['Hi\r\n\x1b]133;A\x1b\\'], prompt: false },
  { name: 'a marked prompt', chunks: [`Hi\r\n${PROMPT_MARK}$ `], prompt: true },
  { name: 'a mark that never ends', chunks: ['Hi\r\n\x1b]133;A'], prompt: true },
  { name: 'a long line', chunks: ['.'.repeat(1_000), '.'], prompt: true },
]) {
  test(`${name} ${isPrompt ? 'counts' : 'does not count'} as a prompt`, () => {
    const { startup, show } = starting()
    for (const chunk of chunks) show(chunk)
    jest.advanceTimersByTime(WAITS.promptMs)
    expect(startup.readiness).toBe(isPrompt ? ShellReadiness.Ready : ShellReadiness.Starting)
  })
}

test('a prompt mark does not count as a prompt wherever output chunks split it', () => {
  for (let cut = 1; cut < PROMPT_MARK.length; cut += 1) {
    const { startup, show } = starting()
    show(`Hi\r\n${PROMPT_MARK.slice(0, cut)}`)
    show(PROMPT_MARK.slice(cut))
    jest.advanceTimersByTime(WAITS.promptMs)
    expect(startup.readiness).toBe(ShellReadiness.Starting)
  }
})
