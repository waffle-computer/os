import { expect, test } from 'bun:test'
import { ConfirmBusyError } from '../../src/ui/confirm-bar'
import { fixture } from './fixture'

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
  await session.close()
})

test('HostControlServer serves status, save, pkg, reset, confirmation busy, and cancel on SIGINT', async () => {
  const app = fixture()
  const { session, fs } = app
  let confirmResetCalls = 0
  const nextResetConfirm = false
  let holdResetConfirm: ReturnType<typeof Promise.withResolvers<boolean>> | undefined
  let abortedConfirm = false

  session.confirmations = {
    async confirmReset(signal) {
      confirmResetCalls++
      if (holdResetConfirm) {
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

  const origFlush = fs.flush
  fs.flush = async () => {
    throw new Error('storage offline')
  }
  const saveErr = hub.connect({ pid: 9, generation: 1 })
  saveErr.send('{"cmd":"save","argv":[],"cwd":"/home/user"}\n')
  const errFrames = await collectFrames(saveErr)
  expect(errFrames[0]).toMatchObject({ type: 'error', code: 1 })
  expect(String(errFrames[0]?.message)).toContain('storage offline')
  fs.flush = origFlush

  // 3. reset declined via host confirmation bar returns error code 1
  const resetDeclined = hub.connect({ pid: 10, generation: 1 })
  resetDeclined.send('{"cmd":"reset","argv":[],"cwd":"/home/user"}\n')
  const declinedFrames = await collectFrames(resetDeclined)
  expect(confirmResetCalls).toBe(1)
  expect(declinedFrames).toEqual([{ type: 'error', message: 'Reset cancelled.', code: 1 }])

  // 4. cancel frame aborts pending confirmation cleanly
  holdResetConfirm = Promise.withResolvers<boolean>()
  const resetCancelled = hub.connect({ pid: 11, generation: 1 })
  resetCancelled.send('{"cmd":"reset","argv":[],"cwd":"/home/user"}\n')
  for (let i = 0; i < 20 && confirmResetCalls < 2; i++) {
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  resetCancelled.send('{"type":"cancel"}\n')
  resetCancelled.close()
  await holdResetConfirm.promise
  expect(abortedConfirm).toBe(true)
  holdResetConfirm = undefined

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
