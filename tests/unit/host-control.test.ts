import { expect, test } from 'bun:test'
import { PowerAction, type RuntimeLocalListener } from '@waffle-os/runtime'
import {
  HostControlServer,
  MAX_PENDING_LIFECYCLE_COMMANDS,
  MAX_REQUEST_BYTES,
  type InitLifecycleEvent,
} from '../../src/session/host-control'
import { ConfirmBusyError } from '../../src/ui/confirm-bar'
import { createMockLocalListener, fixture } from './fixture'

async function collectFrames(
  client: ReturnType<NonNullable<ReturnType<typeof fixture>['hostHub']>['connect']>,
) {
  const frames: Record<string, unknown>[] = []
  for (;;) {
    const line = await client.readLine()
    if (line === undefined) break
    frames.push(JSON.parse(line) as Record<string, unknown>)
  }
  return frames
}

test('HostControlServer authenticates init-lifecycle strictly on pid===1 and initImageGeneration', async () => {
  const app = fixture()
  const { session, boots } = app
  await session.open()
  const hub = app.hostHub!

  // Non-PID-1 spoofed registration is rejected immediately.
  const spoofPid = hub.connect({ pid: 2, generation: 1 })
  spoofPid.send('{"role":"init-lifecycle"}\n')
  expect(JSON.parse((await spoofPid.readLine())!)).toMatchObject({ ok: false })
  expect(await spoofPid.readLine()).toBeUndefined()

  // Wrong generation for PID 1 is rejected.
  const spoofGen = hub.connect({ pid: 1, generation: 99 })
  spoofGen.send('{"role":"init-lifecycle"}\n')
  expect(JSON.parse((await spoofGen.readLine())!)).toMatchObject({ ok: false })
  expect(await spoofGen.readLine()).toBeUndefined()

  // Authentic PID 1 with matching generation succeeds and receives exact console generation.
  const init = hub.connect({ pid: 1, generation: 1 })
  init.send('{"role":"init-lifecycle"}\n')
  expect(JSON.parse((await init.readLine())!)).toEqual({
    ok: true,
    console: { tty: '/dev/console', generation: boots[0]!.consoleHandle.generation },
  })

  // Duplicate second registration from PID 1 is rejected.
  const dupInit = hub.connect({ pid: 1, generation: 1 })
  dupInit.send('{"role":"init-lifecycle"}\n')
  expect(JSON.parse((await dupInit.readLine())!)).toMatchObject({ ok: false })
  expect(await dupInit.readLine()).toBeUndefined()

  init.close()
  await init.closed
  await session.close()
})

test('HostControlServer serves status, save, pkg, reset, confirmation busy, and cancel on SIGINT', async () => {
  const app = fixture()
  const { session, fs } = app
  let confirmResetCalls = 0
  const nextResetConfirm = false
  let holdResetConfirm: ReturnType<typeof Promise.withResolvers<boolean>> | undefined
  let confirmEntered: ReturnType<typeof Promise.withResolvers<void>> | undefined
  let abortedConfirm = false

  session.confirmations = {
    async confirmReset(signal) {
      confirmResetCalls++
      if (holdResetConfirm) {
        confirmEntered?.resolve()
        signal.addEventListener(
          'abort',
          () => {
            abortedConfirm = true
            holdResetConfirm?.resolve(false)
          },
          { once: true },
        )
        return holdResetConfirm.promise
      }
      return nextResetConfirm
    },
    async confirmClean() {
      return false
    },
  }
  await session.open()
  const hub = app.hostHub!

  // 1. status streams stdout + exit 0
  const statusClient = hub.connect({ pid: 7, generation: 1 })
  statusClient.send('{"cmd":"status","argv":[],"cwd":"/home/user"}\n')
  const statusFrames = await collectFrames(statusClient)
  expect(
    statusFrames.some((f) => f.type === 'stdout' && String(f.data).includes('/home/user on OPFS')),
  ).toBe(true)
  expect(statusFrames.at(-1)).toEqual({ type: 'exit', code: 0 })

  // 2. save succeeds and returns concrete error when flush fails
  const saveOk = hub.connect({ pid: 8, generation: 1 })
  saveOk.send('{"cmd":"save","argv":[],"cwd":"/home/user"}\n')
  expect(await collectFrames(saveOk)).toEqual([
    { type: 'stdout', data: 'Synced /home/user to OPFS\n' },
    { type: 'exit', code: 0 },
  ])

  const origFlush = fs.sync
  fs.sync = async () => {
    throw new Error('storage offline')
  }
  const saveErr = hub.connect({ pid: 9, generation: 1 })
  saveErr.send('{"cmd":"save","argv":[],"cwd":"/home/user"}\n')
  const errFrames = await collectFrames(saveErr)
  expect(errFrames[0]).toMatchObject({ type: 'error', code: 1 })
  expect(String(errFrames[0]?.message)).toContain('storage offline')
  fs.sync = origFlush

  // 3. reset declined via host confirmation bar returns error code 1
  const resetDeclined = hub.connect({ pid: 10, generation: 1 })
  resetDeclined.send('{"cmd":"reset","argv":[],"cwd":"/home/user"}\n')
  const declinedFrames = await collectFrames(resetDeclined)
  expect(confirmResetCalls).toBe(1)
  expect(declinedFrames).toEqual([{ type: 'error', message: 'Reset cancelled.', code: 1 }])

  // 4. cancel frame aborts pending confirmation cleanly
  holdResetConfirm = Promise.withResolvers<boolean>()
  confirmEntered = Promise.withResolvers<void>()
  const resetCancelled = hub.connect({ pid: 11, generation: 1 })
  resetCancelled.send('{"cmd":"reset","argv":[],"cwd":"/home/user"}\n')
  await confirmEntered.promise
  resetCancelled.send('{"type":"cancel"}\n')
  resetCancelled.close()
  await holdResetConfirm.promise
  expect(abortedConfirm).toBe(true)
  holdResetConfirm = undefined
  confirmEntered = undefined

  // 5. concurrent confirmation busy error surfaces cleanly
  session.confirmations = {
    async confirmReset() {
      throw new ConfirmBusyError()
    },
    async confirmClean() {
      throw new ConfirmBusyError()
    },
  }
  const busyClient = hub.connect({ pid: 12, generation: 1 })
  busyClient.send('{"cmd":"reset","argv":[],"cwd":"/home/user"}\n')
  expect(await collectFrames(busyClient)).toEqual([
    { type: 'error', message: 'Another confirmation is already pending.', code: 1 },
  ])

  // 6. invalid usage
  const badPkg = hub.connect({ pid: 13, generation: 1 })
  badPkg.send('{"cmd":"pkg","argv":["bogus"],"cwd":"/home/user"}\n')
  expect(await collectFrames(badPkg)).toEqual([
    { type: 'error', message: 'Use pkg list, pkg install NAME or pkg clean', code: 2 },
  ])

  await session.close()
})

test('HostControlServer latches lifecycle after EOF, bounds pre-registration queue, and rejects post-disconnect sends', async () => {
  const mock = createMockLocalListener()
  const listener = {
    port: mock.port,
    async close() {
      mock.close()
    },
  } as unknown as RuntimeLocalListener
  const lifecycleEvents: InitLifecycleEvent[] = []
  const twoEventsReceived = Promise.withResolvers<void>()
  const disconnectedEvent = Promise.withResolvers<void>()
  let disconnected = 0
  const server = new HostControlServer(listener, () => {}, {
    commands: {
      desktop: () => Promise.reject(new Error('unused')),
      status: () => Promise.reject(new Error('unused')),
      listPrograms: () => [],
      installProgram: () => Promise.resolve(),
      cleanImages: () => Promise.resolve(true),
      checkpoint: () => Promise.resolve({ ok: true }),
      confirmReset: () => Promise.resolve(false),
      confirmClean: () => Promise.resolve(false),
      triggerReset: () => {},
    },
    onLifecycleEvent: (event) => {
      lifecycleEvents.push(event)
      if (lifecycleEvents.length === 2) twoEventsReceived.resolve()
    },
    onLifecycleDisconnected: () => {
      disconnected++
      disconnectedEvent.resolve()
    },
  })
  server.setBootContext({
    initImageGeneration: 7,
    consoleTty: '/dev/console',
    consoleGeneration: 1,
  })

  // Before PID 1 connects, shutdown returns false (no queuing), while open-tty queues up to the cap.
  expect(await server.sendShutdown(PowerAction.PowerOff)).toBe(false)
  for (let i = 0; i < MAX_PENDING_LIFECYCLE_COMMANDS; i++) {
    expect(await server.sendOpenTty(`/dev/pts/${i + 1}`, i + 1)).toBe(true)
  }
  expect(await server.sendOpenTty('/dev/pts/overflow', 999)).toBe(false)

  const init = mock.hub.connect({ pid: 1, generation: 7 })
  init.send('{"role":"init-lifecycle"}\n')
  expect(JSON.parse((await init.readLine())!)).toEqual({
    ok: true,
    console: { tty: '/dev/console', generation: 1 },
  })
  for (let i = 0; i < MAX_PENDING_LIFECYCLE_COMMANDS; i++) {
    expect(JSON.parse((await init.readLine())!)).toEqual({
      event: 'open-tty',
      tty: `/dev/pts/${i + 1}`,
      generation: i + 1,
    })
  }

  // Coalesced lifecycle frames in a single chunk are dispatched in order.
  init.send(
    '{"event":"tty-started","tty":"/dev/pts/1","generation":1,"pid":10}\n' +
      '{"event":"tty-exited","tty":"/dev/pts/1","generation":1,"pid":10,"status":0}\n',
  )
  await twoEventsReceived.promise
  expect(lifecycleEvents).toEqual([
    { event: 'tty-started', tty: '/dev/pts/1', generation: 1, pid: 10 },
    { event: 'tty-exited', tty: '/dev/pts/1', generation: 1, pid: 10, status: 0 },
  ])

  // Close PID 1 (EOF): transitions permanently to disconnected and rejects re-registration.
  init.close()
  await Promise.all([disconnectedEvent.promise, init.closed])
  expect(disconnected).toBe(1)
  expect(server.lifecycleAvailable).toBe(false)
  expect(await server.sendOpenTty('/dev/pts/late', 2)).toBe(false)
  expect(await server.sendCloseTty('/dev/pts/1', 1)).toBe(false)
  expect(await server.sendShutdown(PowerAction.Reboot)).toBe(false)

  const reRegister = mock.hub.connect({ pid: 1, generation: 7 })
  reRegister.send('{"role":"init-lifecycle"}\n')
  expect(JSON.parse((await reRegister.readLine())!)).toMatchObject({ ok: false })
  expect(await reRegister.readLine()).toBeUndefined()

  await server.close()
})

test('HostControlServer NDJSON framing enforces byte limit across splits and discards unterminated EOF', async () => {
  const app = fixture()
  const { session, events } = app
  await session.open()
  const hub = app.hostHub!

  // 1. Split frame across 3 chunks succeeds.
  const split = hub.connect({ pid: 20, generation: 1 })
  split.send('{"cmd":')
  split.send('"save","argv":')
  split.send('[]}\n')
  expect(await collectFrames(split)).toEqual([
    { type: 'stdout', data: 'Synced /home/user to OPFS\n' },
    { type: 'exit', code: 0 },
  ])

  // 2. Exact 16 KiB boundary frame (16383 bytes + '\n' = 16384 bytes) split right before '\n' succeeds.
  const boundaryBase = '{"cmd":"save","argv":[]}'
  const exactPayload = boundaryBase + ' '.repeat(MAX_REQUEST_BYTES - 1 - boundaryBase.length)
  expect(exactPayload.length + 1).toBe(MAX_REQUEST_BYTES)
  const exact = hub.connect({ pid: 21, generation: 1 })
  exact.send(exactPayload)
  exact.send('\n')
  expect(await collectFrames(exact)).toEqual([
    { type: 'stdout', data: 'Synced /home/user to OPFS\n' },
    { type: 'exit', code: 0 },
  ])

  const flushesBeforeReject = events.filter((e) => e === 'flush').length

  // 3. Oversized split frame (10000 + 6385 = 16385 bytes including '\n') is rejected without dispatching.
  const oversizedPayload = boundaryBase + ' '.repeat(MAX_REQUEST_BYTES - boundaryBase.length) + '\n'
  expect(oversizedPayload.length).toBe(MAX_REQUEST_BYTES + 1)
  const oversized = hub.connect({ pid: 22, generation: 1 })
  oversized.send(oversizedPayload.slice(0, 10_000))
  oversized.send(oversizedPayload.slice(10_000))
  expect(await collectFrames(oversized)).toEqual([])

  // 4. Unterminated trailing bytes delivered before EOF are discarded without dispatching.
  const unterminated = hub.connect({ pid: 23, generation: 1 })
  unterminated.send('{"cmd":"save","argv":[]}')
  unterminated.close()
  expect(await collectFrames(unterminated)).toEqual([])
  await unterminated.closed

  // 5. Unterminated trailing bytes followed by a receive error are also discarded without dispatching.
  const recvErr = hub.connect({ pid: 24, generation: 1 })
  recvErr.send('{"cmd":"save","argv":[]}')
  recvErr.failReceive(5)
  expect(await collectFrames(recvErr)).toEqual([])
  await recvErr.closed

  expect(events.filter((e) => e === 'flush')).toHaveLength(flushesBeforeReject)
  await session.close()
})
