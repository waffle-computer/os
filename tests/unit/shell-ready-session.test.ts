import {
  BootOutcomeKind,
  PowerAction,
  RuntimeFileError,
  RuntimeFileFailure,
} from '@waffle-os/runtime'
import { expect, jest, spyOn, test } from 'bun:test'
import { LINE_EDITOR_READS, ShellReadiness } from '../../src/session/shell-startup'
import { HaltReason, Phase } from '../../src/session/state'
import { WasiErrno } from '../../src/session/terminal-io'
import { fixture, type MockBootedTerminalHandle, type MockLocalClient } from './fixture'

const encode = (text: string) => new TextEncoder().encode(text)
const PROMPT = encode(`${LINE_EDITOR_READS}~ $ `)
const COMMAND = encode('ls\r')
/** The display's answer to a cursor position query. */
const ANSWER = encode('\x1b[1;1R')

type Harness = ReturnType<typeof fixture>

async function booted(harness = fixture()) {
  await harness.session.open()
  return harness
}

async function init({ hostHub }: Harness): Promise<MockLocalClient> {
  const peer = hostHub!.connect({ pid: 1, generation: 1 })
  peer.send('{"role":"init-lifecycle"}\n')
  await peer.readLine()
  return peer
}

/** Opens a terminal window; `exited` settles when the session reports its shell gone. */
async function opened(
  { session, boots }: Harness,
  peer: MockLocalClient,
  onFailed?: Parameters<Harness['session']['openExtraTerminal']>[1]['onFailed'],
) {
  const exited = Promise.withResolvers<void>()
  const port = await session.openExtraTerminal(
    { cols: 80, rows: 24 },
    { output: () => {}, onExited: exited.resolve, onFailed },
  )
  await peer.readLine() // open-tty
  return { port: port!, tty: boots.at(-1)!.extraHandles.at(-1)!, exited: exited.promise }
}

function report(
  peer: MockLocalClient,
  event: string,
  { slavePath, generation }: Pick<MockBootedTerminalHandle, 'slavePath' | 'generation'>,
  fields: object,
) {
  peer.send(`${JSON.stringify({ event, tty: slavePath, generation, ...fields })}\n`)
}

/** Ends the guest, so the session closes without asking init. */
async function halt({ session, boots }: Harness) {
  const closed = Promise.withResolvers<void>()
  session.onChange = ({ phase, closing }) => {
    if (phase === Phase.Closed && !closing) closed.resolve()
  }
  boots.at(-1)!.resolveOutcome({ kind: BootOutcomeKind.STOPPED })
  await closed.promise
}

test('Ready comes before the console shell is ready, and typing waits for its prompt', async () => {
  const harness = await booted()
  const { session, boots } = harness
  const { consoleHandle } = boots[0]!
  expect(session.state.phase).toBe(Phase.Ready)
  expect(session.attached).toBe(true)
  expect(session.console.readiness).toBe(ShellReadiness.Starting)
  const sent = session.writeInput(COMMAND)
  await session.writeReply(ANSWER)
  expect(consoleHandle.writes).toEqual([ANSWER])

  consoleHandle.pushOutput(PROMPT)
  expect(await session.console.ready).toBe(ShellReadiness.Ready)
  await sent
  expect(consoleHandle.writes).toEqual([ANSWER, COMMAND])
  await halt(harness)
})

test('each terminal waits for its own shell, not for init reporting the process started', async () => {
  const harness = await booted()
  const peer = await init(harness)
  const first = await opened(harness, peer)
  const second = await opened(harness, peer)
  const sent = first.port.io.send(COMMAND)
  report(peer, 'tty-started', first.tty, { pid: 7 })
  second.tty.pushOutput(PROMPT)
  expect(await second.port.io.ready).toBe(ShellReadiness.Ready)
  expect(first.port.io.readiness).toBe(ShellReadiness.Starting)
  expect(harness.session.console.readiness).toBe(ShellReadiness.Starting)
  expect(first.tty.writes).toEqual([])

  first.tty.pushOutput(PROMPT)
  await sent
  expect(first.tty.writes).toEqual([COMMAND])
  expect(second.tty.writes).toEqual([])
  await halt(harness)
})

test('tty-failed carries the reason and the errno through the drain', async () => {
  const harness = await booted()
  const peer = await init(harness)
  const failures: unknown[] = []
  const { tty, exited } = await opened(harness, peer, (message, startup) => {
    failures.push([message, startup?.errno])
  })
  report(peer, 'tty-failed', tty, { error: 'spawn failed', errno: 48 })
  await exited
  expect(failures).toEqual([['spawn failed', 48]])
  await halt(harness)
})

const missing = (reason: RuntimeFileFailure) =>
  new RuntimeFileError(new URL('https://waffle.test/wafflify.wasm'), reason)

/** Runs `check` on a booted session with a way to fail a shell, and returns what was logged. */
async function failingShells(
  check: (context: {
    readonly harness: Harness
    readonly peer: MockLocalClient
    readonly report: (error: unknown) => void
    /** Fails one more shell and returns the file it names. */
    readonly fail: (errno: number) => Promise<unknown>
  }) => Promise<void>,
): Promise<readonly unknown[]> {
  const logged = spyOn(console, 'error').mockImplementation(() => {})
  try {
    const harness = await booted()
    const peer = await init(harness)
    const fail = async (errno: number) => {
      let file: unknown
      const { tty, exited } = await opened(harness, peer, (_message, startup) => {
        file = startup?.file
      })
      report(peer, 'tty-failed', tty, { error: `fork failed: errno=${errno}`, errno })
      await exited
      return file
    }
    await check({ harness, peer, report: harness.options[0]!.onError!, fail })
    await halt(harness)
    return logged.mock.calls.map(([line]) => line)
  } finally {
    logged.mockRestore()
  }
}

test('one report of a missing file explains one failed shell, and a later EIO keeps its own error', async () => {
  await failingShells(async ({ report: runtimeError, fail }) => {
    const file = missing(RuntimeFileFailure.REFUSED)
    runtimeError(new Error('A Worker could not start'))
    expect(await fail(WasiErrno.EIO)).toBeUndefined()
    runtimeError(file)
    expect(await fail(WasiErrno.ENOMEM)).toBeUndefined()
    expect(await fail(WasiErrno.EIO)).toBe(file)
    expect(await fail(WasiErrno.EIO)).toBeUndefined()
  })
})

test('reports that arrive before init answers go to the failed shells in order', async () => {
  await failingShells(async ({ harness, peer, report: runtimeError, fail }) => {
    const dropped = missing(RuntimeFileFailure.UNREACHABLE)
    const refused = missing(RuntimeFileFailure.REFUSED)
    runtimeError(dropped)
    runtimeError(refused)
    expect(await fail(WasiErrno.EIO)).toBe(dropped)
    expect(await fail(WasiErrno.EIO)).toBe(refused)

    // The shell of a window the user closed takes its report along.
    const closed = await opened(harness, peer)
    await closed.port.close()
    runtimeError(dropped)
    report(peer, 'tty-failed', closed.tty, { error: 'fork failed: errno=29', errno: WasiErrno.EIO })
    expect(await fail(WasiErrno.EIO)).toBeUndefined()

    runtimeError(refused)
    const started = await opened(harness, peer)
    report(peer, 'tty-started', started.tty, { pid: 7 })
    expect(await fail(WasiErrno.EIO)).toBeUndefined()
  })
})

test('a runtime error reaches the browser console with its causes and without URL secrets', async () => {
  const url = 'https://user.test/wafflify.wasm'
  const cause = new Error(`Fetch of ${url}?token=secret#part failed`)
  const error = new AggregateError([new Error('Cleanup failed', { cause })], 'The start failed')
  const lines = await failingShells(async ({ report: runtimeError }) => runtimeError(error))
  expect(lines).toEqual([`The start failed. Cleanup failed. Fetch of ${url} failed.`])
})

test('a console whose shell cannot start reports why, and the halt keeps the reason', async () => {
  const harness = await booted()
  const { session, boots } = harness
  const peer = await init(harness)
  const exited = Promise.withResolvers<unknown>()
  session.onPrimaryExited = exited.resolve
  const console = { slavePath: '/dev/console', generation: boots[0]!.consoleHandle.generation }
  report(peer, 'tty-failed', console, { error: 'fork failed: errno=6', errno: WasiErrno.EAGAIN })
  expect(await exited.promise).toEqual({
    error: 'fork failed: errno=6',
    errno: WasiErrno.EAGAIN,
  })

  const closed = Promise.withResolvers<void>()
  session.onChange = ({ phase, closing }) => {
    if (phase === Phase.Closed && !closing) closed.resolve()
  }
  const poweringDown = session.requestPowerAction(PowerAction.PowerOff, undefined, 'No shell.')
  await peer.readLine()
  boots[0]!.resolveOutcome({
    kind: BootOutcomeKind.POWER_ACTION,
    action: PowerAction.PowerOff,
  })
  await Promise.all([poweringDown, closed.promise])
  expect(session.state).toMatchObject({ haltReason: HaltReason.PowerOff, message: 'No shell.' })
  await session.open()
  expect(session.state.phase).toBe(Phase.Ready)
  expect(session.state.message).toBeUndefined()
  await session.close()
})

for (const { name, lose } of [
  {
    name: 'exits',
    lose: (peer: MockLocalClient, tty: MockBootedTerminalHandle) =>
      report(peer, 'tty-exited', tty, { pid: 7, status: 1 }),
  },
  {
    name: 'fails to start',
    lose: (peer: MockLocalClient, tty: MockBootedTerminalHandle) =>
      report(peer, 'tty-failed', tty, { error: 'spawn failed' }),
  },
  { name: 'loses init', lose: (peer: MockLocalClient) => peer.close() },
]) {
  test(`a terminal whose shell ${name} while input is held ends and drops it`, async () => {
    const harness = await booted()
    const peer = await init(harness)
    const { port, tty, exited } = await opened(harness, peer)
    const { ready } = port.io
    const sent = port.io.send(COMMAND)
    lose(peer, tty)
    expect(await ready).toBe(ShellReadiness.Ended)
    await Promise.all([sent, exited])
    expect(tty.writes).toEqual([])
    await halt(harness)
  })
}

test('a terminal closed before init started its shell ends at once and drops held input', async () => {
  const harness = await booted()
  const peer = await init(harness)
  const { port, tty } = await opened(harness, peer)
  const sent = port.io.send(COMMAND)
  await port.close()
  expect(tty.closed).toBe(false)
  expect(await port.io.ready).toBe(ShellReadiness.Ended)
  await sent

  tty.pushOutput(PROMPT)
  report(peer, 'tty-started', tty, { pid: 7 })
  await peer.readLine() // close-tty
  expect(tty.writes).toEqual([])
  await halt(harness)
})

test('closing the session ends a shell that never got ready', async () => {
  const harness = await booted()
  const { ready } = harness.session.console
  const sent = harness.session.writeInput(COMMAND)
  await halt(harness)
  expect(await ready).toBe(ShellReadiness.Ended)
  await sent
  expect(harness.boots[0]!.consoleHandle.writes).toEqual([])
})

test('a second boot waits for its own console prompt and gets none of the first one’s input', async () => {
  const harness = await booted()
  const { session, boots } = harness
  boots[0]!.consoleHandle.pushOutput(PROMPT)
  expect(await session.console.ready).toBe(ShellReadiness.Ready)
  await halt(harness)
  expect(session.console.readiness).toBe(ShellReadiness.Ended)
  await session.writeInput(encode('lost\r'))

  await session.open()
  expect(session.console.readiness).toBe(ShellReadiness.Starting)
  const sent = session.writeInput(COMMAND)
  const second = boots[1]!.consoleHandle
  expect(second.writes).toEqual([])
  second.pushOutput(PROMPT)
  expect(await session.console.ready).toBe(ShellReadiness.Ready)
  await sent
  expect(second.writes).toEqual([COMMAND])
  await halt(harness)
})

function parking({ fs, options }: Harness) {
  return (parked: boolean) => {
    fs.state = { status: 'ready', parked }
    options.at(-1)!.filesystem!.onStateChange!(fs.state)
  }
}

/** Longer than any wait for a prompt. */
const LONG = 10 * 60_000

test('no shell becomes ready while parked; each has its own wait left afterwards', async () => {
  jest.useFakeTimers()
  const harness = await booted()
  const peer = await init(harness)
  const setParked = parking(harness)
  try {
    const before = (await opened(harness, peer)).port.io
    setParked(true)
    const during = (await opened(harness, peer)).port.io
    const shells = [harness.session.console, before, during]
    const readiness = () => shells.map((shell) => shell.readiness)
    jest.advanceTimersByTime(LONG)
    expect(readiness()).toEqual(shells.map(() => ShellReadiness.Starting))

    setParked(false)
    expect(readiness()).toEqual(shells.map(() => ShellReadiness.Starting))
    jest.advanceTimersByTime(LONG)
    expect(readiness()).toEqual(shells.map(() => ShellReadiness.Ready))
  } finally {
    jest.useRealTimers()
  }
  await halt(harness)
})

test('a parked session keeps held input for the prompt, and closing it ends the shell', async () => {
  const harness = await booted()
  const { session, boots } = harness
  const setParked = parking(harness)
  setParked(true)
  const sent = session.writeInput(COMMAND)
  expect(session.console.readiness).toBe(ShellReadiness.Starting)
  setParked(false)
  boots[0]!.consoleHandle.pushOutput(PROMPT)
  expect(await session.console.ready).toBe(ShellReadiness.Ready)
  await sent
  expect(boots[0]!.consoleHandle.writes).toEqual([COMMAND])
  await halt(harness)

  await session.open()
  setParked(true)
  const { ready } = session.console
  const dropped = session.writeInput(COMMAND)
  await session.close()
  expect(await ready).toBe(ShellReadiness.Ended)
  await dropped
  expect(boots[1]!.consoleHandle.writes).toEqual([])
})
