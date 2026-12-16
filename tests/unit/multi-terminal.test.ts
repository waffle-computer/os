import { BootOutcomeKind, PowerAction } from '@waffle-os/runtime'
import { expect, test } from 'bun:test'
import { Phase } from '../../src/session/state'
import {
  fixture,
  type MockBootHandle,
  type MockLocalClient,
  type MockLocalListenerHub,
} from './fixture'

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
}

async function waitUntil(predicate: () => boolean, attempts = 40): Promise<void> {
  for (let i = 0; i < attempts && !predicate(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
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
      output: () => {},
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
  let exited = 0
  let primaryExited = 0
  session.onPrimaryExited = () => {
    primaryExited++
  }
  const port = await session.openExtraTerminal(
    { cols: 80, rows: 24 },
    {
      output: (bytes) => {
        received.push(new TextDecoder().decode(bytes))
      },
      onExited: () => {
        exited++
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

  await waitUntil(() => exited > 0)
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
  session.output = async (bytes) => {
    if (new TextDecoder().decode(bytes).includes('pause-me')) {
      sinkEntered.resolve()
      await releaseSink.promise
    }
  }
  boots[0]!.consoleHandle.pushOutput(new TextEncoder().encode('pause-me'))
  await sinkEntered.promise

  const closingPrimary = session.closePrimaryTerminal()
  let closeSettled = false
  const closingSession = session.close().then(() => {
    closeSettled = true
  })
  const shutdown1 = JSON.parse((await init1.readLine())!) as { event: string }
  expect(shutdown1.event).toBe('shutdown')
  boots[0]!.resolveOutcome({ kind: BootOutcomeKind.POWER_ACTION, action: PowerAction.PowerOff })
  await waitUntil(() => closeSettled, 5)
  expect(closeSettled).toBe(false)

  releaseSink.resolve()
  await Promise.all([closingPrimary, closingSession])
  expect(session.attached).toBe(false)
  expect(session.state.phase).toBe(Phase.Closed)
  init1.close()

  // Rebooting must succeed without "TerminalIo is already attached." and without boot 1 close-tty.
  session.output = () => {}
  await session.open()
  expect(session.state.phase).toBe(Phase.Ready)
  expect(boots).toHaveLength(2)
  const { peer: init2, handshake: handshake2 } = await connectInit(app.hostHubs[1]!)
  expect(handshake2.ok).toBe(true)

  const extra = await session.openExtraTerminal(
    { cols: 80, rows: 24 },
    { output: () => {}, onExited: () => {} },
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

  let exitedA = 0
  let failedA: string | undefined
  const portA = await session.openExtraTerminal(
    { cols: 80, rows: 24 },
    {
      output: () => {},
      onExited: () => {
        exitedA++
      },
      onFailed: (msg) => {
        failedA = msg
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
      output: () => {},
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
  await waitUntil(() => exitedA > 0)
  expect(exitedA).toBe(1)
  expect(failedA).toContain('disconnected')
  expect(boots[0]!.extraHandles[0]!.drained).toBe(true)
  expect(boots[0]!.extraHandles[1]!.drained).toBe(true)
  expect(exitedB).toBe(0)
  expect(failedB).toBeUndefined()

  // After permanent lifecycle disconnect, opening another terminal returns null cleanly.
  const denied = await session.openExtraTerminal(
    { cols: 80, rows: 24 },
    { output: () => {}, onExited: () => {} },
  )
  expect(denied).toBeNull()
  expect(boots[0]!.extraHandles).toHaveLength(2)

  await session.close()
})

test('rejecting output sink reports error and closes affected extra and primary terminals via session', async () => {
  const app = fixture()
  const { session, boots } = app
  await session.open()
  const { peer: initPeer } = await connectInit(app.hostHub!)

  let extraFailed: string | undefined
  let extraExited = 0
  const port = await session.openExtraTerminal(
    { cols: 80, rows: 24 },
    {
      output: async () => {
        throw new Error('extra sink boom')
      },
      onFailed: (msg) => {
        extraFailed = msg
      },
      onExited: () => {
        extraExited++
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
  await waitUntil(() => extraExited > 0)
  expect(extraFailed).toContain('extra sink boom')
  expect(extraExited).toBe(1)
  expect(port!.io.attached).toBe(false)
  await port!.io.send(new Uint8Array([65]))

  let primaryErr: unknown
  let primaryExited = 0
  session.onOutputError = (err) => {
    primaryErr = err
  }
  session.onPrimaryExited = () => {
    primaryExited++
  }
  session.output = async () => {
    throw new Error('primary sink boom')
  }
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
  await waitUntil(() => primaryExited > 0)
  expect(String(primaryErr)).toContain('primary sink boom')
  expect(primaryExited).toBe(1)
  expect(session.attached).toBe(false)
  await session.writeInput(new Uint8Array([66]))

  await closeWithPowerOff(session, initPeer, boots[0]!)
})
