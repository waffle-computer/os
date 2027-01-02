import { BootOutcomeKind, PowerAction } from '@waffle-os/runtime'
import { expect, test } from 'bun:test'
import { Phase } from '../../src/session/state'
import {
  createMockBootedTerminal,
  fixture,
  type MockBootHandle,
  type MockLocalClient,
  type MockLocalListenerHub,
} from './fixture'
import { localDisplay } from './fixtures/terminal-display'

async function connectInit(hub: MockLocalListenerHub): Promise<{
  readonly peer: MockLocalClient
  readonly handshake: { ok: boolean; console: { tty: string; generation: number } }
}> {
  const peer = hub.connect({ pid: 1, generation: 1 })
  peer.send('{"role":"init-lifecycle"}\n')
  const handshake = JSON.parse((await peer.readLine())!) as {
    ok: boolean
    console: { tty: string; generation: number }
  }
  return { peer, handshake }
}

function sendTtyStarted(
  peer: MockLocalClient,
  handle: { readonly slavePath: string; readonly generation: number },
  pid: number,
) {
  peer.send(
    JSON.stringify({
      event: 'tty-started',
      tty: handle.slavePath,
      generation: handle.generation,
      pid,
    }) + '\n',
  )
}

async function closeWithPowerOff(
  session: ReturnType<typeof fixture>['session'],
  peer: MockLocalClient,
  boot: MockBootHandle,
) {
  const closing = session.close()
  const cmd = JSON.parse((await peer.readLine())!) as { event: string }
  expect(cmd.event).toBe('shutdown')
  boot.resolveOutcome({ kind: BootOutcomeKind.POWER_ACTION, action: PowerAction.PowerOff })
  await closing
  peer.close()
  await peer.closed
}

test('extra terminal keeps master open across open-tty handshake and handles close during handshake', async () => {
  const app = fixture()
  const { session, boots } = app
  await session.open()
  expect(app.hostHub).toBeDefined()

  const { peer: initPeer, handshake } = await connectInit(app.hostHub!)
  expect(handshake.ok).toBe(true)
  expect(handshake.console.tty).toBe('/dev/console')

  let exitedCount = 0
  const port = await session.openExtraTerminal(
    { cols: 90, rows: 28 },
    {
      output: localDisplay(),
      onExited: () => {
        exitedCount++
      },
    },
  )
  expect(port).not.toBeNull()
  const extraHandle = boots[0]!.extraHandles[0]!
  expect(extraHandle.slavePath).toBe('/dev/pts/1')

  const openCmd = JSON.parse((await initPeer.readLine())!) as {
    event: string
    tty: string
    generation: number
  }
  expect(openCmd).toEqual({
    event: 'open-tty',
    tty: '/dev/pts/1',
    generation: extraHandle.generation,
  })

  // Closing mid-handshake defers master close until tty-started arrives (zero slot-reuse race).
  await port!.close()
  expect(extraHandle.closed).toBe(false)

  sendTtyStarted(initPeer, extraHandle, 42)
  const closeCmd = JSON.parse((await initPeer.readLine())!) as {
    event: string
    tty: string
    generation: number
  }
  expect(closeCmd).toEqual({
    event: 'close-tty',
    tty: '/dev/pts/1',
    generation: extraHandle.generation,
  })
  expect(extraHandle.drained).toBe(true)
  expect(exitedCount).toBe(0)

  await closeWithPowerOff(session, initPeer, boots[0]!)
  expect(session.state.phase).toBe(Phase.Closed)
})

test('tty-exited drains output and fires only that terminal exit callback without harming primary', async () => {
  const app = fixture()
  const { session, boots } = app
  await session.open()
  const { peer: initPeer } = await connectInit(app.hostHub!)

  const received: string[] = []
  const exitedEvent = Promise.withResolvers<void>()
  let exited = 0
  let primaryExited = 0
  session.onPrimaryExited = () => {
    primaryExited++
  }
  const port = await session.openExtraTerminal(
    { cols: 80, rows: 24 },
    {
      output: localDisplay((bytes) => {
        received.push(new TextDecoder().decode(bytes))
      }),
      onExited: () => {
        exited++
        exitedEvent.resolve()
      },
    },
  )
  expect(port).not.toBeNull()
  const extraHandle = boots[0]!.extraHandles[0]!
  await initPeer.readLine() // open-tty

  sendTtyStarted(initPeer, extraHandle, 99)
  extraHandle.pushOutput(new TextEncoder().encode('hello from pts1\n'))
  initPeer.send(
    JSON.stringify({
      event: 'tty-exited',
      tty: extraHandle.slavePath,
      generation: extraHandle.generation,
      pid: 99,
      status: 0,
    }) + '\n',
  )

  await exitedEvent.promise
  expect(exited).toBe(1)
  expect(primaryExited).toBe(0)
  expect(extraHandle.drained).toBe(true)
  expect(received.join('')).toContain('hello from pts1')
  expect(session.state.phase).toBe(Phase.Ready)

  await closeWithPowerOff(session, initPeer, boots[0]!)
})

test('session teardown joins paused primary drain before reboot and isolates close-tty per boot', async () => {
  const app = fixture()
  const { session, boots } = app
  await session.open()
  const { peer: init1 } = await connectInit(app.hostHubs[0]!)

  const sinkEntered = Promise.withResolvers<void>()
  const releaseSink = Promise.withResolvers<void>()
  session.output = localDisplay(async (bytes) => {
    if (new TextDecoder().decode(bytes).includes('pause-me')) {
      sinkEntered.resolve()
      await releaseSink.promise
    }
  })
  boots[0]!.consoleHandle.pushOutput(new TextEncoder().encode('pause-me'))
  await sinkEntered.promise

  const order: string[] = []
  const closingSession = session.close().then(() => {
    order.push('session-closed')
  })
  const shutdown1 = JSON.parse((await init1.readLine())!) as { event: string }
  expect(shutdown1.event).toBe('shutdown')
  order.push('shutdown-sent')
  boots[0]!.resolveOutcome({ kind: BootOutcomeKind.POWER_ACTION, action: PowerAction.PowerOff })
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  expect(order).toEqual(['shutdown-sent'])

  order.push('release-sink')
  releaseSink.resolve()
  await closingSession
  expect(order).toEqual(['shutdown-sent', 'release-sink', 'session-closed'])
  expect(session.attached).toBe(false)
  expect(session.state.phase).toBe(Phase.Closed)
  init1.close()
  await init1.closed

  // Rebooting must succeed without "TerminalIo is already attached." and without boot 1 close-tty.
  session.output = localDisplay()
  await session.open()
  expect(session.state.phase).toBe(Phase.Ready)
  expect(boots).toHaveLength(2)
  const { peer: init2, handshake: handshake2 } = await connectInit(app.hostHubs[1]!)
  expect(handshake2.ok).toBe(true)

  const extra = await session.openExtraTerminal(
    { cols: 80, rows: 24 },
    { output: localDisplay(), onExited: () => {} },
  )
  expect(extra).not.toBeNull()
  const firstCmdOnBoot2 = JSON.parse((await init2.readLine())!) as { event: string; tty: string }
  expect(firstCmdOnBoot2.event).toBe('open-tty')
  expect(firstCmdOnBoot2.tty).toBe(extra!.tty)

  await closeWithPowerOff(session, init2, boots[1]!)
})

test('lifecycle disconnect retires pending open-tty masters and rejects further extra terminals', async () => {
  const app = fixture()
  const { session, boots } = app
  await session.open()
  const { peer: initPeer } = await connectInit(app.hostHub!)

  const exitedAEvent = Promise.withResolvers<void>()
  let exitedA = 0
  const failures: { message: string; startup: boolean }[] = []
  const portA = await session.openExtraTerminal(
    { cols: 80, rows: 24 },
    {
      output: localDisplay(),
      onExited: () => {
        exitedA++
        exitedAEvent.resolve()
      },
      onFailed: (message, startup) => {
        failures.push({ message, startup: startup !== undefined })
      },
    },
  )
  expect(portA).not.toBeNull()
  await initPeer.readLine()

  let exitedB = 0
  let failedB: string | undefined
  const portB = await session.openExtraTerminal(
    { cols: 80, rows: 24 },
    {
      output: localDisplay(),
      onExited: () => {
        exitedB++
      },
      onFailed: (msg) => {
        failedB = msg
      },
    },
  )
  expect(portB).not.toBeNull()
  await initPeer.readLine()
  // User closes portB before tty-started arrives.
  await portB!.close()

  initPeer.close()
  await Promise.all([exitedAEvent.promise, initPeer.closed])
  expect(exitedA).toBe(1)
  expect(failures).toEqual([
    {
      message: 'Init has lost its connection to the page. Reboot to open new terminals.',
      startup: true,
    },
  ])
  expect(boots[0]!.extraHandles[0]!.drained).toBe(true)
  expect(boots[0]!.extraHandles[1]!.drained).toBe(true)
  expect(exitedB).toBe(0)
  expect(failedB).toBeUndefined()

  // After permanent lifecycle disconnect, opening another terminal returns null cleanly.
  const denied = await session.openExtraTerminal(
    { cols: 80, rows: 24 },
    { output: localDisplay(), onExited: () => {} },
  )
  expect(denied).toBeNull()
  expect(boots[0]!.extraHandles).toHaveLength(2)

  await session.close()
})

test('rejecting output sink retires extra and primary terminals even when the error reporter throws', async () => {
  const app = fixture()
  const { session, boots } = app
  await session.open()
  const { peer: initPeer } = await connectInit(app.hostHub!)

  const extraExitedEvent = Promise.withResolvers<void>()
  let extraFailed: string | undefined
  let extraExited = 0
  const port = await session.openExtraTerminal(
    { cols: 80, rows: 24 },
    {
      output: localDisplay(async () => {
        throw new Error('extra sink boom')
      }),
      onFailed: (msg) => {
        extraFailed = msg
        throw new Error('disposed view notice failed')
      },
      onExited: () => {
        extraExited++
        extraExitedEvent.resolve()
      },
    },
  )
  expect(port).not.toBeNull()
  const extraHandle = boots[0]!.extraHandles[0]!
  await initPeer.readLine() // open-tty
  sendTtyStarted(initPeer, extraHandle, 77)
  extraHandle.pushOutput(new TextEncoder().encode('boom'))

  const extraCloseCmd = JSON.parse((await initPeer.readLine())!) as {
    event: string
    tty: string
    generation: number
  }
  expect(extraCloseCmd).toEqual({
    event: 'close-tty',
    tty: extraHandle.slavePath,
    generation: extraHandle.generation,
  })
  await extraExitedEvent.promise
  expect(extraFailed).toContain('extra sink boom')
  expect(extraExited).toBe(1)
  expect(port!.io.attached).toBe(false)
  await port!.io.send(new Uint8Array([65]))

  const primaryExitedEvent = Promise.withResolvers<void>()
  let primaryErr: unknown
  let primaryExited = 0
  session.onOutputError = (err) => {
    primaryErr = err
    throw new Error('primary notice failed')
  }
  session.onPrimaryExited = () => {
    primaryExited++
    primaryExitedEvent.resolve()
  }
  session.output = localDisplay(async () => {
    throw new Error('primary sink boom')
  })
  boots[0]!.consoleHandle.pushOutput(new TextEncoder().encode('boom'))

  const primaryCloseCmd = JSON.parse((await initPeer.readLine())!) as {
    event: string
    tty: string
    generation: number
  }
  expect(primaryCloseCmd).toEqual({
    event: 'close-tty',
    tty: '/dev/console',
    generation: boots[0]!.consoleHandle.generation,
  })
  await primaryExitedEvent.promise
  expect(String(primaryErr)).toContain('primary sink boom')
  expect(primaryExited).toBe(1)
  expect(session.attached).toBe(false)
  await session.writeInput(new Uint8Array([66]))

  await closeWithPowerOff(session, initPeer, boots[0]!)
})

test('user closing tty2 during paused tty-exited drain and pending close before tty-failed never fire late exits', async () => {
  const app = fixture()
  const { session, boots } = app
  await session.open()
  const { peer: initPeer } = await connectInit(app.hostHub!)

  // (a) tty2 receives tty-exited while its output sink is paused, then user closes tty2.
  const sinkPaused = Promise.withResolvers<void>()
  const releaseSink = Promise.withResolvers<void>()
  let exited2 = 0
  const port2 = await session.openExtraTerminal(
    { cols: 80, rows: 24 },
    {
      output: localDisplay(async (bytes) => {
        if (new TextDecoder().decode(bytes).includes('hold-drain')) {
          sinkPaused.resolve()
          await releaseSink.promise
        }
      }),
      onExited: () => {
        exited2++
      },
    },
  )
  expect(port2).not.toBeNull()
  const handle2 = boots[0]!.extraHandles[0]!
  await initPeer.readLine() // open-tty
  sendTtyStarted(initPeer, handle2, 51)
  handle2.pushOutput(new TextEncoder().encode('hold-drain'))
  await sinkPaused.promise

  initPeer.send(
    JSON.stringify({
      event: 'tty-exited',
      tty: handle2.slavePath,
      generation: handle2.generation,
      pid: 51,
      status: 0,
    }) + '\n',
  )
  const drainStarted = Promise.withResolvers<void>()
  const origCloseAndDrain = handle2.terminal.closeAndDrain.bind(handle2.terminal)
  handle2.terminal.closeAndDrain = async () => {
    drainStarted.resolve()
    await origCloseAndDrain()
  }
  await drainStarted.promise

  // User clicks close while drain is still in flight; port2.close() joins the drain and suppresses onExited.
  const userClose = port2!.close()
  releaseSink.resolve()
  await userClose
  expect(exited2).toBe(0)
  expect(session.state.phase).toBe(Phase.Ready)

  // (b) User closes tty3 mid-handshake, then tty-failed arrives; must drain without firing onFailed or onExited.
  let exited3 = 0
  let failed3: string | undefined
  const port3 = await session.openExtraTerminal(
    { cols: 80, rows: 24 },
    {
      output: localDisplay(),
      onExited: () => {
        exited3++
      },
      onFailed: (msg) => {
        failed3 = msg
      },
    },
  )
  expect(port3).not.toBeNull()
  const handle3 = boots[0]!.extraHandles[1]!
  await initPeer.readLine() // open-tty
  const handle3Drained = Promise.withResolvers<void>()
  const origClose3 = handle3.terminal.closeAndDrain.bind(handle3.terminal)
  handle3.terminal.closeAndDrain = async () => {
    await origClose3()
    handle3Drained.resolve()
  }
  await port3!.close()
  initPeer.send(
    JSON.stringify({
      event: 'tty-failed',
      tty: handle3.slavePath,
      generation: handle3.generation,
      error: 'spawn failed',
    }) + '\n',
  )
  await handle3Drained.promise
  await port3!.close()
  expect(handle3.drained).toBe(true)
  expect(exited3).toBe(0)
  expect(failed3).toBeUndefined()
  expect(session.state.phase).toBe(Phase.Ready)

  await closeWithPowerOff(session, initPeer, boots[0]!)
})

function pendingTerminal(app: ReturnType<typeof fixture>) {
  const ready = Promise.withResolvers<never>()
  const handle = createMockBootedTerminal('/dev/pts/9', 99)
  app.boots[0]!.system.openTerminal = () => ({ ...handle.terminal, ready: ready.promise })
  const opening = app.session.openExtraTerminal(
    { cols: 80, rows: 24 },
    { output: localDisplay(), onExited: () => {} },
  )
  return { handle, opening, reject: ready.reject }
}

test('a live session closes a refused PTY and preserves ENOSPC', async () => {
  const app = fixture()
  await app.session.open()
  const { peer } = await connectInit(app.hostHub!)
  const { handle, opening, reject } = pendingTerminal(app)
  const error = Object.assign(new Error('host tty request failed'), { errno: 51 })
  reject(error)
  await expect(opening).rejects.toBe(error)
  expect(handle.closed).toBe(true)
  await closeWithPowerOff(app.session, peer, app.boots[0]!)
})

test('a PTY rejected during close goes away without reporting a refusal', async () => {
  const app = fixture()
  await app.session.open()
  const { peer } = await connectInit(app.hostHub!)
  const { handle, opening, reject } = pendingTerminal(app)
  const closing = app.session.close()
  expect(JSON.parse((await peer.readLine())!)).toMatchObject({ event: 'shutdown' })
  reject(new Error('Terminal is closed'))
  expect(await opening).toBeNull()
  expect(handle.closed).toBe(true)
  app.boots[0]!.resolveOutcome({ kind: BootOutcomeKind.STOPPED })
  await closing
  peer.close()
  await peer.closed
})

test('in-flight openExtraTerminal whose tty.ready settles after resetHome begins is rejected and closed', async () => {
  const app = fixture()
  const { session, boots } = app
  await session.open()
  const { peer: initPeer } = await connectInit(app.hostHub!)

  const lateReady = Promise.withResolvers<{
    readonly slavePath: string
    readonly generation: number
  }>()
  const lateHandle = createMockBootedTerminal('/dev/pts/9', 99)
  const deferredTerminal = {
    ...lateHandle.terminal,
    ready: lateReady.promise,
  }
  boots[0]!.system.openTerminal = () => deferredTerminal

  const opening = session.openExtraTerminal(
    { cols: 80, rows: 24 },
    { output: localDisplay(), onExited: () => {} },
  )

  // Begin resetHome() while tty.ready is still pending.
  const resetting = session.resetHome()
  const shutdownCmd = JSON.parse((await initPeer.readLine())!) as { event: string; mode: string }
  expect(shutdownCmd).toMatchObject({ event: 'shutdown', mode: 'reboot' })

  // Resolving tty.ready now must close the late master without sending open-tty or returning a port.
  lateReady.resolve({ slavePath: '/dev/pts/9', generation: 99 })
  expect(await opening).toBeNull()
  expect(lateHandle.closed).toBe(true)

  boots[0]!.resolveOutcome({ kind: BootOutcomeKind.POWER_ACTION, action: PowerAction.Reboot })
  await resetting
  expect(session.state.phase).toBe(Phase.Ready)
  expect(boots).toHaveLength(2)
  initPeer.close()
  await session.close()
})
