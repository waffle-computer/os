import { PowerAction } from '@waffle-os/runtime'
import { afterEach, expect, jest, spyOn, test } from 'bun:test'
import { HostControlServer, LifecycleEvent } from '../../src/session/host-control'
import type { ManagedTerminalPort } from '../../src/session/session'
import { WasiErrno } from '../../src/session/terminal-io'
import { createMockBootedTerminal, fixture } from './fixture'
import { localDisplay } from './fixtures/terminal-display'

afterEach(() => jest.useRealTimers())

type App = ReturnType<typeof fixture>
const full = Object.assign(new Error('host tty request failed'), { errno: WasiErrno.ENOSPC })

/** Keep init's callback so the test can deliver an exit even after its connection is gone. */
async function boot(app: App = fixture()) {
  const { session } = app
  const bind = spyOn(HostControlServer, 'bind')
  try {
    await session.open()
    const { onLifecycleEvent: report } = bind.mock.calls[0]![1]
    return { app, session, report, system: app.boots.at(-1)!.system }
  } finally {
    bind.mockRestore()
  }
}

type Boot = Awaited<ReturnType<typeof boot>>

/** Stop the fixture disk's background sync timer before switching to fake timers. */
async function useFakeTimers({ app }: Boot) {
  await (await app.disk).dispose()
  jest.useFakeTimers()
}

function open({ session }: Boot, cancelled?: () => boolean) {
  return session.openExtraTerminal(
    { cols: 80, rows: 24 },
    { output: localDisplay(), onExited: () => {}, cancelled },
  )
}

/** Close the master and leave the shell holding its end until init reports its exit. */
async function closeWindow(run: Boot) {
  const port = (await open(run))!
  const { tty, generation } = port
  run.report({ event: LifecycleEvent.TtyStarted, tty, generation, pid: 7 })
  await port.close()
  return port
}

function exit(run: Boot, { tty, generation }: ManagedTerminalPort) {
  run.report({ event: LifecycleEvent.TtyExited, tty, generation, pid: 7, status: 0 })
}

/** Only the slots the test releases are available. Count each refused master when closed. */
function atLimit({ system }: Boot) {
  const allocate = system.openTerminal.bind(system)
  let free = 0
  let closed = 0
  let refused = Promise.withResolvers<void>()
  system.openTerminal = (geometry) => {
    if (free > 0) {
      free--
      return allocate(geometry)
    }
    const { terminal } = createMockBootedTerminal('/dev/pts/unused', 0)
    return {
      ...terminal,
      ready: Promise.reject(full),
      close() {
        terminal.close()
        closed++
        refused.resolve()
        refused = Promise.withResolvers<void>()
      },
    }
  }
  return {
    release: () => free++,
    closed: () => closed,
    refused: () => refused.promise,
  }
}

test('two requests for one closing terminal get one terminal and one refusal', async () => {
  const run = await boot()
  const port = await closeWindow(run)
  const slots = atLimit(run)
  const results = Promise.allSettled([open(run), open(run)])
  await slots.refused()
  expect(slots.closed()).toBe(2)
  slots.release()
  exit(run, port)
  expect(await results).toMatchObject([
    { status: 'fulfilled', value: { tty: '/dev/pts/2' } },
    { status: 'rejected', reason: full },
  ])
  expect(slots.closed()).toBe(3)
  await run.session.close()
})

test('the request that missed the first slot waits for the other closing terminal', async () => {
  const run = await boot()
  const first = await closeWindow(run)
  const second = await closeWindow(run)
  const slots = atLimit(run)
  const results = Promise.all([open(run), open(run)])
  await slots.refused()
  slots.release()
  exit(run, second)
  await slots.refused()
  expect(slots.closed()).toBe(3)
  slots.release()
  exit(run, first)
  expect((await results).map((port) => port?.tty)).toEqual(['/dev/pts/3', '/dev/pts/4'])
  await run.session.close()
})

test('a window closed during the wait never claims the freed slot', async () => {
  const run = await boot()
  const closing = await closeWindow(run)
  const slots = atLimit(run)
  let cancelled = false
  const opening = open(run, () => cancelled)
  await slots.refused()
  cancelled = true
  slots.release()
  exit(run, closing)
  expect(await opening).toBeNull()
  expect(await open(run)).not.toBeNull()
  await run.session.close()
})

test('a missing exit permits one last attempt and leaves no wait behind', async () => {
  const run = await boot()
  await useFakeTimers(run)
  try {
    await closeWindow(run)
    const slots = atLimit(run)
    const opening = open(run)
    await slots.refused()
    jest.runAllTimers()
    await expect(opening).rejects.toBe(full)
    await expect(open(run)).rejects.toBe(full)
    expect(slots.closed()).toBe(3)
  } finally {
    jest.useRealTimers()
    await run.session.close()
  }
})

test('closing the session ends the wait without another attempt', async () => {
  const run = await boot()
  await useFakeTimers(run)
  await closeWindow(run)
  const slots = atLimit(run)
  const opening = open(run)
  await slots.refused()
  const closing = run.session.close()
  expect(jest.getTimerCount()).toBe(0)
  await closing
  expect(await opening).toBeNull()
  expect(slots.closed()).toBe(1)
})

test('a late exit from a previous boot cannot wake a new request for the same key', async () => {
  const old = await boot()
  await old.session.close()
  const run = await boot(old.app)
  const closing = await closeWindow(run)
  const slots = atLimit(run)
  const opening = open(run)
  await slots.refused()
  exit(old, closing)
  // Allow a wrongly awakened request to try and fail before the slot is available.
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(slots.closed()).toBe(1)
  slots.release()
  exit(run, closing)
  expect(await opening).not.toBeNull()
  await run.session.close()
})

test('a window closed before tty-failed releases its master before another request retries', async () => {
  const run = await boot()
  const port = (await open(run))!
  const { tty, generation } = port
  await useFakeTimers(run)
  await port.close()
  const slots = atLimit(run)
  const handle = run.app.boots[0]!.extraHandles[0]!
  const drain = handle.terminal.closeAndDrain
  handle.terminal.closeAndDrain = async () => {
    await drain()
    slots.release()
  }
  const opening = open(run)
  await slots.refused()
  expect(jest.getTimerCount()).toBe(1)
  run.report({ event: LifecycleEvent.TtyFailed, tty, generation, error: 'spawn failed' })
  await port.close()
  expect(jest.getTimerCount()).toBe(0)
  expect(await opening).not.toBeNull()
  expect(handle.drained).toBe(true)
  expect(slots.closed()).toBe(1)
  await run.session.close()
})

test('losing init ends a wait even if the shell never reports an exit', async () => {
  const run = await boot()
  const peer = run.app.hostHub!.connect({ pid: 1, generation: 1 })
  peer.send('{"role":"init-lifecycle"}\n')
  await peer.readLine()
  await useFakeTimers(run)
  await closeWindow(run)
  await peer.readLine() // open-tty
  await peer.readLine() // close-tty
  const slots = atLimit(run)
  const opening = open(run)
  await slots.refused()
  peer.close()
  await peer.closed
  expect(jest.getTimerCount()).toBe(0)
  expect(await opening).toBeNull()
  expect(run.session.terminalOpenError).toBe(
    'Init has lost its connection to the page. Reboot to open new terminals.',
  )
  expect(slots.closed()).toBe(1)
  await run.session.close()
})

test('a power request cancels the wait and its timer before another attempt', async () => {
  const run = await boot()
  await useFakeTimers(run)
  try {
    await closeWindow(run)
    const slots = atLimit(run)
    const opening = open(run)
    await slots.refused()
    expect(jest.getTimerCount()).toBe(1)
    const poweringDown = run.session.requestPowerAction(PowerAction.Reboot)
    expect(jest.getTimerCount()).toBe(0)
    expect(await opening).toBeNull()
    expect(slots.closed()).toBe(1)
    await poweringDown
  } finally {
    jest.useRealTimers()
    await run.session.close()
  }
})

test('an exit between the allocation and the rejection still gives the open another try', async () => {
  const run = await boot()
  const port = await closeWindow(run)
  const slots = atLimit(run)
  // The kernel has already refused the request, but the page has not read the answer.
  const opening = open(run)
  slots.release()
  exit(run, port)
  expect(await opening).not.toBeNull()
  expect(slots.closed()).toBe(1)
  await run.session.close()
})

for (const shellFirst of [false, true]) {
  const order = shellFirst ? 'the shell exits first' : 'the user closes first'
  test(`when ${order}, the slot waits for output to drain`, async () => {
    const run = await boot()
    const port = (await open(run))!
    const { tty, generation } = port
    run.report({ event: LifecycleEvent.TtyStarted, tty, generation, pid: 7 })
    const handle = run.app.boots[0]!.extraHandles[0]!
    const drain = handle.terminal.closeAndDrain
    const release = Promise.withResolvers<void>()
    handle.terminal.closeAndDrain = async () => {
      await release.promise
      await drain()
    }
    await useFakeTimers(run)
    if (shellFirst) exit(run, port)
    const close = port.close()
    const slots = atLimit(run)
    const opening = open(run)
    await slots.refused()
    if (!shellFirst) exit(run, port)
    expect(jest.getTimerCount()).toBe(1)
    slots.release()
    release.resolve()
    await close
    expect(await opening).not.toBeNull()
    expect(slots.closed()).toBe(1)
    await run.session.close()
  })
}

test('a failed output sink closes the master and waits for the shell to exit', async () => {
  const run = await boot()
  const retired = Promise.withResolvers<void>()
  const port = (await run.session.openExtraTerminal(
    { cols: 80, rows: 24 },
    {
      output: localDisplay(() => {
        throw new Error('sink failed')
      }),
      onExited: retired.resolve,
    },
  ))!
  const { tty, generation } = port
  run.report({ event: LifecycleEvent.TtyStarted, tty, generation, pid: 7 })
  const handle = run.app.boots[0]!.extraHandles[0]!
  handle.pushOutput(new Uint8Array([65]))
  await retired.promise
  expect(handle.closed).toBe(true)
  const slots = atLimit(run)
  const opening = open(run)
  await slots.refused()
  slots.release()
  exit(run, port)
  expect(await opening).not.toBeNull()
  expect(slots.closed()).toBe(1)
  await run.session.close()
})
