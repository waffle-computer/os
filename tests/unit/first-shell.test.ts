import { BootOutcomeKind, type RootedFilesystem } from '@waffle-os/runtime'
import { afterEach, expect, jest, test } from 'bun:test'
import type { ProcessFiles } from '../../src/session/terminals/login-shell'
import { LINE_EDITOR_READS, ShellReadiness } from '../../src/session/shell-startup'
import { Phase } from '../../src/session/state'
import { fixture, type MockBootedTerminalHandle, type MockLocalClient } from './fixture'
import { desktopBoot } from './fixtures/desktop-boot'
import { firstDisplay, localDisplay } from './fixtures/terminal-display'

const SIZE = { cols: 100, rows: 30 }
const encode = (text: string) => new TextEncoder().encode(text)
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const PROMPT = `${LINE_EDITOR_READS}~ $ `

/** The device numbers of `/dev/console`, which is the first terminal, and of the one for the window. */
const ON_CONSOLE = 0x8800
const ON_WINDOW = 0x8801
const NOWHERE = 0

interface Child {
  readonly terminal: number
  readonly state?: string
  readonly session?: number
}
/** Init's children by PID. A session of its own is the usual one. */
type Processes = Map<number, Child>

function processFiles(processes: Processes): ProcessFiles {
  const root = {
    async *readdir() {
      yield [1, ...processes.keys()].map((pid) => ({ name: encode(String(pid)) }))
      yield [{ name: encode('self') }]
    },
    async close() {},
  }
  return {
    root: async () => root as unknown as RootedFilesystem,
    async readFile(path) {
      const pid = Number(path.split('/')[2])
      if (pid === 1) return encode('1 (init) S 0 1 1 0 -1')
      const found = processes.get(pid)
      if (!found) return undefined
      const { state = 'S', session = pid, terminal } = found
      return encode(`${pid} (-ba) sh) ${state} 1 ${pid} ${session} ${terminal} -1`)
    },
  }
}

const running: ReturnType<typeof fixture>[] = []
afterEach(async () => {
  jest.useRealTimers()
  for (const { session, boots } of running.splice(0)) {
    boots.at(-1)?.resolveOutcome({ kind: BootOutcomeKind.STOPPED })
    await session.close()
  }
})

async function boot(processes: Processes = new Map(), desktop = true) {
  const harness = fixture()
  running.push(harness)
  const { session, fs, boots } = harness
  const files = processFiles(processes)
  const root = fs.root.bind(fs)
  Object.assign(fs, {
    readFile: files.readFile,
    root: (path: string, options: { symlinks: 'reject' }) =>
      path === '/proc' ? files.root(path, options) : root(path, options),
  })
  const printed: string[] = []
  const first = firstDisplay(SIZE)
  if (desktop) {
    session.desktop = desktopBoot
    session.prepareFirstShell = async () => first.display
  }
  session.output = { write: (bytes) => void printed.push(decode(bytes)) }
  await session.open()
  const { consoleHandle: console, extraHandles } = boots[0]!
  return { ...harness, first, console, tty: extraHandles[0]!, extraHandles, printed }
}
type Booted = Awaited<ReturnType<typeof boot>>

async function init({ hostHub }: Booted) {
  const peer = hostHub!.connect({ pid: 1, generation: 1 })
  peer.send('{"role":"init-lifecycle"}\n')
  const { console } = JSON.parse((await peer.readLine())!) as { console: { tty: string } }
  return { peer, tty: console.tty }
}

/** Init no longer waits for the page's answer. */
async function giveUp(booted: Booted) {
  const { peer } = await init(booted)
  peer.close()
  await peer.closed
}

function report(
  peer: MockLocalClient,
  event: string,
  { slavePath, generation }: MockBootedTerminalHandle,
  fields: object = { pid: 7 },
) {
  peer.send(`${JSON.stringify({ event, tty: slavePath, generation, ...fields })}\n`)
}

async function until(done: () => unknown) {
  while (!done()) await Bun.sleep(1)
}

async function terminalLines({ hostHub }: Booted) {
  const client = hostHub!.connect({ pid: 12, generation: 1 })
  client.send('{"cmd":"status","argv":[]}\n')
  const frame = JSON.parse((await client.readLine())!) as { type: string; data: string }
  expect(frame.type).toBe('stdout')
  expect(JSON.parse((await client.readLine())!)).toEqual({ type: 'exit', code: 0 })
  return frame.data.split('\n').filter((line) => line.startsWith('Terminal:'))
}

/** The first window, as its view opens. */
function show({ session, first: { display, seen } }: Booted) {
  const news: string[] = []
  const exited = Promise.withResolvers<void>()
  const port = session.firstShell!.open(SIZE, {
    output: display,
    onFailed: (message) => void news.push(message),
    onExited: () => {
      news.push('exited')
      exited.resolve()
    },
  })
  return { port, seen, news, exited: exited.promise }
}

test('Console gives init one login on /dev/console and reports its exit', async () => {
  const booted = await boot(new Map(), false)
  const { console, session, extraHandles, printed } = booted
  const exited = Promise.withResolvers<void>()
  session.onPrimaryExited = () => exited.resolve()
  const { peer, tty } = await init(booted)
  expect(tty).toBe('/dev/console')
  expect(extraHandles).toBeEmpty()
  expect(session.firstShell).toBeUndefined()
  const primary = { ...console, slavePath: tty }
  report(peer, 'tty-started', primary)
  console.pushOutput(encode(PROMPT))
  expect(await session.console.ready).toBe(ShellReadiness.Ready)
  await session.writeInput(encode('exit\r'))
  expect(console.writes.map(decode)).toEqual(['exit\r'])
  expect(printed).toEqual([PROMPT])
  report(peer, 'tty-exited', primary, { pid: 7, status: 0 })
  await exited.promise
  expect(console.drained).toBe(true)
})

test('init gets a terminal of its own for the first window, and the console only prints', async () => {
  const booted = await boot()
  const { console, tty, printed, session } = booted
  const { peer, tty: named } = await init(booted)
  expect(named).toBe(tty.slavePath)
  report(peer, 'tty-started', tty)
  tty.pushOutput(encode(`welcome\n${PROMPT}`))
  console.pushOutput(encode('init: up\n'))

  const { port, seen } = show(booted)
  const { io } = (await port)!
  expect(await session.firstShell!.ready).toBe(ShellReadiness.Ready)
  expect(seen).toEqual([`welcome\n${PROMPT}`])
  expect(printed).toEqual(['init: up\n'])
  expect(tty.resizes.at(-1)).toEqual(SIZE)
  await io.send(encode('ls\r'))
  expect(tty.writes.map(decode)).toEqual(['ls\r'])
  expect(console.writes).toEqual([])
  expect((await session.status()).cols).toBe(SIZE.cols)
})

test('a window that is there first has its size before the shell starts', async () => {
  const booted = await boot()
  const { peer } = await init(booted)
  const { port, seen } = show(booted)
  expect(booted.tty.resizes.at(-1)).toEqual(SIZE)
  const query = '\x1b[6n'
  const reply = encode('\x1b[1;1R')
  booted.console.pushOutput(encode(query))
  await until(() => seen.includes(query))
  await booted.first.answer(reply)
  expect(booted.console.writes).toEqual([reply])
  expect(booted.tty.writes).toBeEmpty()
  report(peer, 'tty-started', booted.tty)
  await port
  expect(booted.first.answer(reply)).toBeUndefined()
  expect(seen).toBeEmpty()
  booted.tty.pushOutput(encode(PROMPT))
  expect(await booted.session.firstShell!.ready).toBe(ShellReadiness.Ready)
  expect(seen).toEqual([PROMPT])
})

test('closing the first window or leaving its shell ends only that shell', async () => {
  const booted = await boot()
  const { peer } = await init(booted)
  const { port } = show(booted)
  report(peer, 'tty-started', booted.tty)
  await (await port)!.close()
  expect(booted.tty.drained).toBe(true)
  expect(booted.console.closed).toBe(false)
  expect(await booted.session.firstShell!.ready).toBe(ShellReadiness.Ended)
  expect(JSON.parse((await peer.readLine())!)).toMatchObject({ event: 'close-tty' })

  const next = await booted.session.openExtraTerminal(SIZE, {
    output: localDisplay(),
    onExited() {},
  })
  expect(next).not.toBeNull()
  expect(booted.session.state.phase).toBe(Phase.Ready)
  const replacement = booted.extraHandles[1]!
  report(peer, 'tty-started', replacement, { pid: 8 })
  replacement.pushOutput(encode(PROMPT))
  expect(await next!.io.ready).toBe(ShellReadiness.Ready)
  next!.io.resize(127, 38)
  expect(replacement.resizes.at(-1)).toEqual({ cols: 127, rows: 38 })
  expect(await terminalLines(booted)).toEqual(['Terminal: 127x38'])
})

test('status omits the grid until only one window remains', async () => {
  const booted = await boot()
  const { session, tty } = booted
  const { peer } = await init(booted)
  const { port } = show(booted)
  report(peer, 'tty-started', tty)
  const first = (await port)!
  tty.pushOutput(encode(PROMPT))
  expect(await first.io.ready).toBe(ShellReadiness.Ready)
  const size = { cols: 115, rows: 32 }
  const second = (await session.openExtraTerminal(size, { output: localDisplay(), onExited() {} }))!
  const extra = booted.extraHandles[1]!
  report(peer, 'tty-started', extra, { pid: 8 })
  extra.pushOutput(encode(PROMPT))
  expect(await second.io.ready).toBe(ShellReadiness.Ready)

  expect(await terminalLines(booted)).toEqual([])
  expect(await session.status(second.io.geometry)).toMatchObject(size)
  await first.close()
  expect(await terminalLines(booted)).toEqual(['Terminal: 115x32'])
  await second.close()
  expect(await terminalLines(booted)).toEqual([])
})

test('status uses the live console grid', async () => {
  const booted = await boot(new Map(), false)
  booted.session.resize(93, 26)
  expect(await terminalLines(booted)).toEqual(['Terminal: 93x26'])
})

test('a window that closes before init answered still ends its shell', async () => {
  const booted = await boot()
  const closing = booted.session.firstShell!.close()
  const { peer } = await init(booted)
  expect(booted.tty.closed).toBe(false)
  report(peer, 'tty-started', booted.tty)
  await closing
  expect(booted.tty.drained).toBe(true)
  expect(await booted.session.firstShell!.ready).toBe(ShellReadiness.Ended)
})

test('a first shell that fails tells its window, also one that opens later', async () => {
  const booted = await boot()
  const { peer } = await init(booted)
  report(peer, 'tty-failed', booted.tty, { error: 'fork failed: errno=6', errno: 6 })
  expect(await booted.session.firstShell!.ready).toBe(ShellReadiness.Ended)
  const { exited, news } = show(booted)
  await exited
  expect(news).toEqual(['fork failed: errno=6', 'exited'])
})

test('the first prompt settles when the boot ends before it', async () => {
  const booted = await boot()
  const { ready } = booted.session.firstShell!
  const { port } = show(booted)
  booted.boots[0]!.resolveOutcome({ kind: BootOutcomeKind.STOPPED })
  expect(await ready).toBe(ShellReadiness.Ended)
  expect(await port).toBeNull()
})

test('the window takes the console when init gave up, with all it printed', async () => {
  const processes: Processes = new Map([[7, { terminal: ON_CONSOLE }]])
  const booted = await boot(processes)
  const { console, tty, session, printed } = booted
  console.pushOutput(encode('init: no page\n'))
  await giveUp(booted)
  console.pushOutput(encode(PROMPT))
  const { port, seen, news, exited } = show(booted)
  const { io } = (await port)!
  expect(await session.firstShell!.ready).toBe(ShellReadiness.Ready)
  expect(tty.closed).toBe(true)
  expect(seen).toEqual(['init: no page\n', PROMPT])
  expect(printed).toEqual(['init: no page\n'])
  await io.send(encode('ls\r'))
  expect(console.writes.map(decode)).toEqual(['ls\r'])
  expect(await terminalLines(booted)).toEqual(['Terminal: 100x30'])
  expect(session.terminalOpenError).toContain('Reboot')
  expect(
    await session.openExtraTerminal(SIZE, { output: localDisplay(), onExited() {} }),
  ).toBeNull()

  // Only the process list tells when that shell ends.
  expect(news).toEqual([])
  processes.delete(7)
  await exited
  expect(news).toEqual(['exited'])
  expect(session.state.phase).toBe(Phase.Ready)
})

test('closing the window hangs up the console shell of an init that gave up', async () => {
  const booted = await boot(new Map([[7, { terminal: ON_CONSOLE }]]))
  const closing = booted.session.firstShell!.close()
  await giveUp(booted)
  await closing
  expect(booted.console.closed).toBe(true)
  expect(await booted.session.firstShell!.ready).toBe(ShellReadiness.Ended)
  expect(booted.session.state.phase).toBe(Phase.Ready)
})

/** Lets the page look at the process list for `seconds`, without waiting that long. */
async function look(seconds: number) {
  for (let ms = 0; ms < seconds * 1_000; ms += 250) {
    jest.advanceTimersByTime(250)
    for (let turn = 0; turn < 20; turn++) await Promise.resolve()
  }
}

test('a shell that is not there yet is starting, however long its files take', async () => {
  const processes: Processes = new Map()
  const booted = await boot(processes)
  const { console, tty, session } = booted
  jest.useFakeTimers()
  await giveUp(booted)
  const { port, seen } = show(booted)
  let readiness: string | undefined
  void session.firstShell!.ready.then((settled) => (readiness = settled))
  await look(60)
  // Forked, but on no terminal yet. Neither is a child without a session of its own.
  processes.set(5, { terminal: ON_CONSOLE, session: 1 }).set(7, { terminal: NOWHERE })
  await look(5)
  expect(readiness).toBeUndefined()
  expect(tty.closed).toBe(false)
  expect(console.closed).toBe(false)

  processes.set(7, { terminal: ON_CONSOLE })
  await look(1)
  await port
  jest.useRealTimers()
  console.pushOutput(encode(PROMPT))
  expect(await session.firstShell!.ready).toBe(ShellReadiness.Ready)
  expect(seen).toEqual([PROMPT])
  expect(tty.closed).toBe(true)
  // The shell drew its prompt for the window.
  expect(console.resizes.at(-1)).toEqual(SIZE)
})

test('init that goes after its answer leaves the shell on the terminal it was given', async () => {
  const processes: Processes = new Map()
  const booted = await boot(processes)
  const { console, tty, session, printed } = booted
  const { port, seen, news, exited } = show(booted)
  await giveUp(booted)
  expect(tty.closed).toBe(false)

  processes.set(7, { terminal: ON_WINDOW })
  const { io } = (await port)!
  tty.pushOutput(encode(PROMPT))
  console.pushOutput(encode('init: up\n'))
  expect(await session.firstShell!.ready).toBe(ShellReadiness.Ready)
  await io.send(encode('ls\r'))
  expect(tty.writes.map(decode)).toEqual(['ls\r'])
  expect(seen).toEqual([PROMPT])
  expect(printed).toEqual(['init: up\n'])
  expect(console.closed).toBe(false)

  processes.set(7, { terminal: ON_WINDOW, state: 'Z' })
  await exited
  expect(news).toEqual(['exited'])
})

test('a terminal whose shell init reported ends with that shell when init is gone', async () => {
  const processes: Processes = new Map([[7, { terminal: ON_WINDOW }]])
  const booted = await boot(processes)
  const { peer } = await init(booted)
  const { port, news, exited } = show(booted)
  report(peer, 'tty-started', booted.tty)
  await port

  const other = Promise.withResolvers<void>()
  const next = await booted.session.openExtraTerminal(SIZE, {
    output: localDisplay(),
    onExited: other.resolve,
  })
  processes.set(9, { terminal: 0x8802 })
  report(peer, 'tty-started', booted.extraHandles[1]!, { pid: 9 })
  await until(() => next?.io.attached)
  peer.close()
  await peer.closed

  processes.delete(9)
  await other.promise
  expect(news).toEqual([])
  processes.delete(7)
  await exited
  expect(news).toEqual(['exited'])
})

test('a system that halts is not taken for shells that exited', async () => {
  for (const [mode, terminal] of Object.entries({ Desktop: ON_WINDOW, Console: ON_CONSOLE })) {
    const desktop = terminal === ON_WINDOW
    const processes: Processes = new Map([[7, { terminal }]])
    const booted = await boot(processes, desktop)
    const { boots, console, session, tty } = booted
    const news: string[] = []
    session.onPrimaryExited = () => void news.push('power off')
    const { peer } = await init(booted)
    const consoleTty = { ...console, slavePath: '/dev/console' }
    report(peer, 'tty-started', desktop ? tty : consoleTty)
    const window = desktop ? show(booted) : undefined
    await window?.port

    jest.useFakeTimers()
    processes.clear()
    peer.close()
    await peer.closed
    // Console mode waits for the kernel, however long its last save takes.
    await look(desktop ? 0.5 : 10)
    expect([mode, news, window?.news ?? []]).toEqual([mode, [], []])
    jest.useRealTimers()
    boots[0]!.resolveOutcome({ kind: BootOutcomeKind.STOPPED })
  }
})

test('a window closed before its shell prompted counts as ended, wherever that shell is', async () => {
  const booted = await boot(new Map([[7, { terminal: ON_CONSOLE }]]))
  const { console, session } = booted
  const closing = session.firstShell!.close()
  expect(await session.firstShell!.ready).toBe(ShellReadiness.Ended)
  console.pushOutput(encode(PROMPT))
  await giveUp(booted)
  await closing
  expect(console.closed).toBe(true)
  expect(await session.firstShell!.ready).toBe(ShellReadiness.Ended)
})

test('a terminal that breaks before init reports on it ends the wait for its prompt', async () => {
  const booted = await boot()
  const { port, news, exited } = show(booted)
  expect(booted.tty.resizes[0]).toEqual(SIZE)
  booted.tty.failOutput(new Error('out of memory'))
  expect(await booted.session.firstShell!.ready).toBe(ShellReadiness.Ended)
  await port
  await exited
  expect(news).toEqual(['out of memory', 'exited'])
})

test('a window that takes the console has parsed its whole prefix before the handoff', async () => {
  const booted = await boot(new Map([[7, { terminal: ON_CONSOLE }]]))
  for (let line = 0; line < 100; line++) booted.console.pushOutput(new Uint8Array(1024).fill(line))
  booted.console.pushOutput(encode('newest'))
  await until(() => booted.printed.at(-1) === 'newest')
  await until(() => booted.first.seen.at(-1) === 'newest')
  const all = booted.printed.join('')
  expect(all.length).toBe(100 * 1024 + 'newest'.length)
  expect(booted.first.seen.join('')).toBe(all)
  await giveUp(booted)
  const { port, seen } = show(booted)
  await port
  expect(seen.join('')).toBe(all)
})
