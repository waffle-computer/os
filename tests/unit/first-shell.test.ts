import { BootOutcomeKind, type RootedFilesystem } from '@waffle-os/runtime'
import { afterEach, expect, test } from 'bun:test'
import { consoleShellEnded, type ProcessFiles } from '../../src/session/terminals/console-shell'
import { LINE_EDITOR_READS, ShellReadiness } from '../../src/session/shell-startup'
import { Phase } from '../../src/session/state'
import { fixture, type MockBootedTerminalHandle, type MockLocalClient } from './fixture'

const TITLE = 'Terminal 1'
const SIZE = { cols: 100, rows: 30 }
const encode = (text: string) => new TextEncoder().encode(text)
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const PROMPT = `${LINE_EDITOR_READS}~ $ `

/** Init's children by PID: their state and session. */
type Processes = Map<number, { state: string; session: number }>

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
      return found && encode(`${pid} (-ba) sh) ${found.state} 1 ${pid} ${found.session} 0 -1`)
    },
  }
}

const running: ReturnType<typeof fixture>[] = []
afterEach(async () => {
  for (const { session, boots } of running.splice(0)) {
    boots.at(-1)?.resolveOutcome({ kind: BootOutcomeKind.STOPPED })
    await session.close()
  }
})

async function boot(processes: Processes = new Map()) {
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
  session.firstWindowTitle = TITLE
  session.output = (bytes) => void printed.push(decode(bytes))
  await session.open()
  const { consoleHandle: console, extraHandles } = boots[0]!
  return { ...harness, console, tty: extraHandles[0]!, extraHandles, printed }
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

/** The first window, as its view opens. */
function show({ session }: Booted) {
  const seen: string[] = []
  const news: string[] = []
  const exited = Promise.withResolvers<void>()
  const port = session.firstShell!.open(SIZE, {
    output: (bytes) => void seen.push(decode(bytes)),
    onFailed: (message) => void news.push(message),
    onExited: () => {
      news.push('exited')
      exited.resolve()
    },
  })
  return { port, seen, news, exited: exited.promise }
}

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
  report(peer, 'tty-started', booted.tty)
  await port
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

  const next = await booted.session.openExtraTerminal(SIZE, { output() {}, onExited() {} })
  expect(next).not.toBeNull()
  expect(booted.session.state.phase).toBe(Phase.Ready)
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
  const processes: Processes = new Map([[7, { state: 'S', session: 7 }]])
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
  expect(session.terminalOpenError).toContain('Reboot')
  expect(await session.openExtraTerminal(SIZE, { output() {}, onExited() {} })).toBeNull()

  // Only the process list tells when that shell ends.
  expect(news).toEqual([])
  processes.delete(7)
  await exited
  expect(news).toEqual(['exited'])
  expect(session.state.phase).toBe(Phase.Ready)
})

test('closing the window hangs up the console shell of an init that gave up', async () => {
  const booted = await boot(new Map([[7, { state: 'S', session: 7 }]]))
  const closing = booted.session.firstShell!.close()
  await giveUp(booted)
  await closing
  expect(booted.console.closed).toBe(true)
  expect(await booted.session.firstShell!.ready).toBe(ShellReadiness.Ended)
  expect(booted.session.state.phase).toBe(Phase.Ready)
})

test('the end of the console shell is that of the process which leads its own session', async () => {
  const processes: Processes = new Map([
    [5, { state: 'S', session: 1 }],
    [7, { state: 'S', session: 7 }],
  ])
  let ended = false
  const watch = consoleShellEnded(processFiles(processes), new AbortController().signal, 1)
  void watch.then(() => (ended = true))
  processes.delete(5)
  await Bun.sleep(20)
  expect(ended).toBe(false)
  processes.set(7, { state: 'Z', session: 7 })
  await watch
  await consoleShellEnded(processFiles(new Map()), new AbortController().signal, 1)
})
