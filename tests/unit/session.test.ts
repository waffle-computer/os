import { test, expect } from 'bun:test'
import { Consent, HaltReason, Phase } from '../../src/session/state'
import { fixture } from './fixture'

test('live PID 1 declines automatic takeover and notifies host consent bar, then explicit release shuts down and flushes', async () => {
  const { session, release, events } = fixture()
  let releasePrompted = 0
  session.onReleaseRequested = () => {
    releasePrompted++
  }
  await session.open()
  expect(await release()).toBe(Consent.Decline)
  expect(releasePrompted).toBe(1)
  expect(session.state.phase).toBe(Phase.Ready)

  await session.releaseWorkspace()
  expect(session.state.phase).toBe(Phase.Closed)
  expect(session.state.haltReason).toBe(HaltReason.Released)
  expect(session.state.synced).toBe(true)
  expect(events.slice(-2)).toEqual(['flush', 'dispose'])
})

test('failed flush during releaseWorkspace reports saveError and never claims release succeeded', async () => {
  const { session, fs } = fixture()
  fs.flush = async () => {
    throw new Error('disk full')
  }
  await session.open()
  await session.releaseWorkspace()
  expect(session.state.phase).toBe(Phase.Closed)
  expect(session.state.haltReason).not.toBe(HaltReason.Released)
  expect(session.state.saveError).toContain('disk full')
  expect(session.state.synced).toBe(false)
})

test('checkpoint returns concrete success/error result during live session and clears saveError on retry', async () => {
  const { session, fs } = fixture()
  const origFlush = fs.flush
  fs.flush = async () => {
    throw new Error('quota')
  }
  await session.open()
  const failed = await session.checkpoint()
  expect(failed.ok).toBe(false)
  if (!failed.ok) expect(failed.error).toContain('quota')
  expect(session.state.saveError).toContain('quota')

  fs.flush = origFlush
  const succeeded = await session.checkpoint()
  expect(succeeded).toEqual({ ok: true })
  expect(session.state.saveError).toBeUndefined()
  await session.close()
})

test('ownership loss stops runtime without flushing a revoked lease and reports accurate message', async () => {
  const { session, events, fs } = fixture()
  await session.open()
  fs.ownershipLost = true
  fs.onOwnershipLost!()
  await session.close()
  expect(session.state.ownershipLost).toBe(true)
  expect(session.state.haltReason).toBe(HaltReason.OwnershipLost)
  expect(session.state.message).toBe('Workspace ownership was lost. Session paused.')
  expect(events).not.toContain('flush')
  expect(events.at(-1)).toBe('dispose')
})

test('reset shuts down PID 1 before deleting home and waits for a fresh boot', async () => {
  const { session, release, fs, events, boots } = fixture()
  await session.open()
  expect(boots).toHaveLength(1)
  expect(await release()).toBe(Consent.Decline)

  const starting = Promise.withResolvers<void>()
  const reopen = Promise.withResolvers<void>()
  fs.ready = () => {
    starting.resolve()
    return reopen.promise
  }
  const resetting = session.resetHome()
  expect(session.resetHome()).toBe(resetting)
  expect(await release()).toBe(Consent.Decline)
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

test('bootId stays constant across checkpoint, increments on reboot, and release emits no Ready updates after stopping', async () => {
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

  const origFlush = fs.flush
  fs.flush = async () => {
    throw new Error('transient flush error')
  }
  expect((await session.checkpoint()).ok).toBe(false)
  expect(session.state.bootId).toBe(firstBootId)
  fs.flush = origFlush
  expect((await session.checkpoint()).ok).toBe(true)
  expect(session.state.bootId).toBe(firstBootId)

  await session.releaseWorkspace()
  expect(readyAfterStopping).toBe(0)
  expect(session.state.phase).toBe(Phase.Closed)
  expect(session.state.haltReason).toBe(HaltReason.Released)

  stoppingStarted = false
  await session.open()
  expect(session.state.bootId).toBe(2)
  expect(seenStates.some((s) => s.phase === Phase.Ready && s.bootId === 2)).toBe(true)
  await session.close()
})

test('releaseWorkspace treats an empty-message forceStop rejection as a shutdown failure', async () => {
  const { session, boots, events } = fixture()
  await session.open()
  boots[0]!.system.forceStop = async () => {
    throw new Error()
  }
  await session.releaseWorkspace()
  expect(session.state.phase).toBe(Phase.Closed)
  expect(session.state.haltReason).toBe(HaltReason.Stopped)
  expect(session.state.synced).toBe(false)
  expect(session.state.message).toBeTruthy()
  expect(events).not.toContain('flush')
  expect(events.at(-1)).toBe('dispose')
})

test('successful final flush on session.close clears prior saveError without emitting Ready', async () => {
  const { session, fs } = fixture()
  const origFlush = fs.flush
  await session.open()

  fs.flush = async () => {
    throw new Error('temporary disk stall')
  }
  const failed = await session.checkpoint()
  expect(failed.ok).toBe(false)
  expect(session.state.saveError).toContain('temporary disk stall')

  fs.flush = origFlush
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
