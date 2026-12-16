import { expect, test } from 'bun:test'
import { Phase } from '../../src/session/state'
import { fixture } from './fixture'

test('extra terminal keeps master open across open-tty handshake and handles close during handshake', async () => {
  const app = fixture()
  const { session, boots } = app
  await session.open()
  expect(app.hostHub).toBeDefined()

  const initPeer = app.hostHub!.connect({ pid: 1, generation: 1 })
  initPeer.send('{"role":"init-lifecycle"}\n')
  const handshake = JSON.parse((await initPeer.readLine())!) as {
    ok: boolean
    console: { tty: string; generation: number }
  }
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

  initPeer.send(
    JSON.stringify({
      event: 'tty-started',
      tty: '/dev/pts/1',
      generation: extraHandle.generation,
      pid: 42,
    }) + '\n',
  )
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

  initPeer.close()
  await session.close()
  expect(session.state.phase).toBe(Phase.Closed)
})

test('tty-exited drains output and fires only that terminal exit callback without harming primary', async () => {
  const app = fixture()
  const { session, boots } = app
  await session.open()

  const initPeer = app.hostHub!.connect({ pid: 1, generation: 1 })
  initPeer.send('{"role":"init-lifecycle"}\n')
  await initPeer.readLine()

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

  initPeer.send(
    JSON.stringify({
      event: 'tty-started',
      tty: extraHandle.slavePath,
      generation: extraHandle.generation,
      pid: 99,
    }) + '\n',
  )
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

  for (let i = 0; i < 40 && exited === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  expect(exited).toBe(1)
  expect(primaryExited).toBe(0)
  expect(extraHandle.drained).toBe(true)
  expect(received.join('')).toContain('hello from pts1')
  expect(session.state.phase).toBe(Phase.Ready)

  initPeer.close()
  await session.close()
})
