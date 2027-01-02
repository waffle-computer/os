import { test, expect } from 'bun:test'
import { BootOutcomeKind, PowerAction } from '@waffle-os/runtime'
import { HaltReason, Phase } from '../../src/session/state'
import { fixture } from './fixture'

type Harness = ReturnType<typeof fixture>

/** Settles once the session shows its end state, which a guest exit reaches on its own. */
function closedState({ session }: Harness) {
  const closed = Promise.withResolvers<void>()
  session.onChange = (state) => {
    if (state.phase === Phase.Closed && !state.closing) closed.resolve()
  }
  return closed.promise
}

const CLOSES = [
  ['close', ({ session }: Harness) => session.close()],
  [
    'power-off request',
    async (harness: Harness) => {
      const closed = closedState(harness)
      await harness.session.requestPowerAction(PowerAction.PowerOff, 0)
      await closed
    },
  ],
  [
    'guest power-off',
    (harness: Harness) => {
      const closed = closedState(harness)
      harness.boots[0]!.resolveOutcome({
        kind: BootOutcomeKind.POWER_ACTION,
        action: PowerAction.PowerOff,
      })
      return closed
    },
  ],
] as const

for (const [name, end] of CLOSES) {
  test(`a ${name} flushes, then lets the runtime go and reports the disk saved`, async () => {
    const harness = fixture()
    await harness.session.open()
    await end(harness)
    expect(harness.session.state).toMatchObject({
      phase: Phase.Closed,
      haltReason: HaltReason.PowerOff,
      synced: true,
    })
    expect(harness.session.state.saveError).toBeUndefined()
    expect(harness.events.slice(-2)).toEqual(['flush', 'dispose'])
  })

  test(`a failed flush during a ${name} reports saveError and never claims the disk is saved`, async () => {
    const harness = fixture()
    harness.fs.sync = async () => {
      throw new Error('disk full')
    }
    await harness.session.open()
    await end(harness)
    expect(harness.session.state).toMatchObject({ phase: Phase.Closed, synced: false })
    expect(harness.session.state.saveError).toContain('disk full')
    expect(harness.events.at(-1)).toBe('dispose')
  })
}

test('a guest crash reports the kernel error, saves the disk and allows a fresh boot', async () => {
  const harness = fixture()
  const { session, boots, events } = harness
  await session.open()
  const closed = closedState(harness)
  boots[0]!.rejectOutcome(new Error('guest worker stopped'))
  await closed
  expect(session.state).toMatchObject({
    haltReason: HaltReason.InitExited,
    message: 'Kernel panic: guest worker stopped',
    synced: true,
  })
  expect(events.slice(-2)).toEqual(['flush', 'dispose'])
  await session.open()
  expect(session.state).toMatchObject({ phase: Phase.Ready, bootId: 2 })
  expect(session.state.message).toBeUndefined()
  await session.close()
})

test('checkpoint returns concrete success/error result during live session and clears saveError on retry', async () => {
  const { session, fs } = fixture()
  const origFlush = fs.sync
  fs.sync = async () => {
    throw new Error('quota')
  }
  await session.open()
  const failed = await session.checkpoint()
  expect(failed.ok).toBe(false)
  if (!failed.ok) expect(failed.error).toContain('quota')
  expect(session.state.saveError).toContain('quota')

  fs.sync = origFlush
  const succeeded = await session.checkpoint()
  expect(succeeded).toEqual({ ok: true })
  expect(session.state.saveError).toBeUndefined()
  await session.close()
})

test('reset shuts down PID 1 before deleting home and waits for a fresh boot', async () => {
  const { session, fs, events, boots } = fixture()
  await session.open()
  expect(boots).toHaveLength(1)

  const starting = Promise.withResolvers<void>()
  const reopen = Promise.withResolvers<void>()
  fs.ready = () => {
    starting.resolve()
    return reopen.promise
  }
  const resetting = session.resetHome()
  expect(session.resetHome()).toBe(resetting)
  await starting.promise
  expect(session.state.phase).toBe(Phase.Booting)
  expect(events.slice(-7)).toEqual([
    'forceStop',
    'root / reject',
    'unlink home/user true',
    'mkdir /home/user',
    'sync',
    'root closed',
    'dispose',
  ])
  reopen.resolve()
  await resetting
  expect(session.state.message).toBe('Home reset.')
  expect(session.state.phase).toBe(Phase.Ready)
  expect(boots).toHaveLength(2)
  await session.close()
})

test('a failed reopen never reports reset success', async () => {
  const { session, fs } = fixture()
  await session.open()
  fs.ready = async () => {
    throw new Error('reopen failed')
  }
  await session.resetHome()
  expect(session.state.phase).toBe(Phase.Failed)
  expect(session.state.message).toContain('reopen failed')
  expect(session.state.message).not.toContain('Home reset.')
})

test('unlink failure or a volatile barrier closes the root and permits a fresh reset', async () => {
  const { session, root, events } = fixture()
  await session.open()
  const { unlink, sync } = root
  root.unlink = async () => {
    throw new Error('unlink failed')
  }
  await session.resetHome()
  expect(session.state.resetFailed).toBe(true)
  expect(events.at(-1)).toBe('root closed')
  root.unlink = unlink
  root.sync = async () => ({ kind: 'volatile' })
  await session.resetHome()
  expect(session.state.message).toContain('partially removed')
  expect(events.at(-1)).toBe('root closed')
  root.sync = sync
  await session.resetHome()
  expect(session.state.phase).toBe(Phase.Ready)
  await session.close()
})

test('reopen stays gated until the closing checkpoint and disposal settle', async () => {
  const { session, runtime, options } = fixture()
  const stop = Promise.withResolvers<void>()
  runtime.dispose = () => stop.promise
  await session.open()
  const closing = session.close()
  expect(session.state.closing).toBe(true)
  expect(session.open()).toBe(closing)
  stop.resolve()
  await closing
  expect(session.state.closing).toBeUndefined()
  await session.open()
  expect(options).toHaveLength(2)
  await session.close()
})

test('reset aborts without deleting home when forceStop fails', async () => {
  const { session, boots, events } = fixture()
  await session.open()
  boots[0]!.system.forceStop = async () => {
    throw new Error('force stop denied')
  }
  await session.resetHome()
  expect(session.state.phase).toBe(Phase.Failed)
  expect(session.state.resetFailed).toBeUndefined()
  expect(session.state.message).toContain('Could not stop guest before reset.')
  expect(session.state.message).toContain('force stop denied')
  expect(events).not.toContain('unlink home/user true')
  expect(events.at(-1)).toBe('dispose')
  expect(boots).toHaveLength(1)
})

test('reset aborts without deleting home when boot.result rejects during graceful shutdown', async () => {
  const app = fixture()
  const { session, boots, events } = app
  await session.open()
  const initPeer = app.hostHub!.connect({ pid: 1, generation: 1 })
  initPeer.send('{"role":"init-lifecycle"}\n')
  await initPeer.readLine()

  const resetting = session.resetHome()
  const shutdownMsg = JSON.parse((await initPeer.readLine())!) as { event: string; mode: string }
  expect(shutdownMsg).toMatchObject({ event: 'shutdown', mode: 'reboot' })
  boots[0]!.rejectOutcome(new Error('guest retirement unproven'))
  await resetting

  expect(session.state.phase).toBe(Phase.Failed)
  expect(session.state.resetFailed).toBeUndefined()
  expect(session.state.message).toContain('Could not stop guest before reset.')
  expect(session.state.message).toContain('guest retirement unproven')
  expect(events).not.toContain('unlink home/user true')
  expect(events.at(-1)).toBe('dispose')
  expect(boots).toHaveLength(1)
  initPeer.close()
})

test('bootId stays constant across checkpoint, increments on reboot, and close emits no Ready updates after stopping', async () => {
  const { session, fs } = fixture()
  const seenStates: (typeof session.state)[] = []
  let stoppingStarted = false
  let readyAfterStopping = 0
  session.onStopping = async () => {
    stoppingStarted = true
  }
  session.onChange = (state) => {
    seenStates.push(state)
    if (stoppingStarted && state.phase === Phase.Ready) readyAfterStopping++
  }

  await session.open()
  const firstBootId = session.state.bootId
  expect(firstBootId).toBe(1)

  const origFlush = fs.sync
  fs.sync = async () => {
    throw new Error('transient flush error')
  }
  expect((await session.checkpoint()).ok).toBe(false)
  expect(session.state.bootId).toBe(firstBootId)
  fs.sync = origFlush
  expect((await session.checkpoint()).ok).toBe(true)
  expect(session.state.bootId).toBe(firstBootId)

  await session.close()
  expect(readyAfterStopping).toBe(0)
  expect(session.state.phase).toBe(Phase.Closed)
  expect(session.state.haltReason).toBe(HaltReason.PowerOff)

  stoppingStarted = false
  await session.open()
  expect(session.state.bootId).toBe(2)
  expect(seenStates.some((s) => s.phase === Phase.Ready && s.bootId === 2)).toBe(true)
  await session.close()
})

test('reset treats an empty-message forceStop rejection as a shutdown failure', async () => {
  const { session, boots, events } = fixture()
  await session.open()
  boots[0]!.system.forceStop = async () => {
    throw new Error()
  }
  await session.resetHome()
  expect(session.state.phase).toBe(Phase.Failed)
  expect(session.state.message).toContain('Could not stop guest before reset.')
  expect(events).not.toContain('unlink home/user true')
  expect(events.at(-1)).toBe('dispose')
})

test('successful final flush on session.close clears prior saveError without emitting Ready', async () => {
  const { session, fs } = fixture()
  const origFlush = fs.sync
  await session.open()

  fs.sync = async () => {
    throw new Error('temporary disk stall')
  }
  const failed = await session.checkpoint()
  expect(failed.ok).toBe(false)
  expect(session.state.saveError).toContain('temporary disk stall')

  fs.sync = origFlush
  let readyDuringClose = 0
  session.onChange = (state) => {
    if (state.phase === Phase.Ready) readyDuringClose++
  }
  await session.close()
  expect(readyDuringClose).toBe(0)
  expect(session.state.phase).toBe(Phase.Closed)
  expect(session.state.synced).toBe(true)
  expect(session.state.saveError).toBeUndefined()
})

test('a checkpoint needs the OPFS receipt even when memory mounts also synced', async () => {
  const { fs, session } = fixture()
  await session.open()
  const ram = { kind: 'volatile', throughMutation: 1n } as const
  fs.sync = async () => [ram]
  expect(await session.checkpoint()).toMatchObject({ ok: false })
  fs.sync = async () => [ram, { kind: 'durable', commit: 1n, throughMutation: 1n, volume: '1' }]
  expect(await session.checkpoint()).toEqual({ ok: true })
  await session.close()
})
