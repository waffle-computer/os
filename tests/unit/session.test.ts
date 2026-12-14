import { test, expect } from 'bun:test'
import { Consent, Phase } from '../../src/session/state'
import { fixture } from './fixture'

test('idle consent blocks launches until abort, including after the flush', async () => {
  const { session, release, events } = fixture()
  await session.open()
  const request = new AbortController()
  expect(await release(request.signal)).toBe(Consent.Release)
  expect(events.at(-1)).toBe('flush')
  await expect(session.run(async () => {})).rejects.toThrow('unavailable')
  request.abort()
  await session.run(async () => {})
  expect(session.state.phase).toBe(Phase.Ready)
  await session.close()
})

test('abort during a stalled flush resumes admission and stale consent declines', async () => {
  const { session, fs, release } = fixture()
  const stalled = Promise.withResolvers<void>()
  fs.flush = () => stalled.promise
  await session.open()
  const request = new AbortController()
  const answer = release(request.signal)
  request.abort()
  expect(session.state.releasing).toBe(true)
  await expect(session.run(async () => {})).rejects.toThrow('unavailable')
  stalled.resolve()
  expect(await answer).toBe(Consent.Decline)
  await session.run(async () => {})
  await session.close()
})

test('post-consent commit failure resumes the still-live owner after a kernel reply', async () => {
  const { session, release, events } = fixture()
  await session.open()
  const resumed = Promise.withResolvers<void>()
  session.onChange = (state) => {
    if (state.releasing === false) resumed.resolve()
  }
  expect(await release()).toBe(Consent.Release)
  await resumed.promise
  expect(events.at(-1)).toBe('drain')
  await session.run(async () => {})
  await session.close()
}, 20_000)

test('failed checkpoint declines and preserves the error until a successful save', async () => {
  const { session, release, fs } = fixture()
  const flush = fs.flush
  fs.flush = async () => {
    throw new Error('quota')
  }
  await session.open()
  expect(await release()).toBe(Consent.Decline)
  expect(session.state.saveError).toContain('quota')
  expect(session.state.releasing).toBe(false)
  fs.flush = flush
  expect(await release()).toBe(Consent.Decline)
  await session.checkpoint()
  expect(session.state.saveError).toBeUndefined()
  expect(await release()).toBe(Consent.Release)
  await session.close()
})

function untilCancelled(events: string[]) {
  return async (signal: AbortSignal) => {
    if (!signal.aborted)
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      )
    events.push('joined')
  }
}

test('loss joins active work without flushing a revoked lease', async () => {
  const { session, events, fs } = fixture()
  await session.open()
  const work = session.run(untilCancelled(events))
  await Promise.resolve()
  fs.ownershipLost = true
  fs.onOwnershipLost!()
  await Promise.all([work, session.close()])
  expect(session.state.message).toContain('lost ownership')
  expect(events.slice(-2)).toEqual(['joined', 'dispose'])
})

test('reset joins work before deletion and waits for a fresh owner', async () => {
  const { session, release, fs, events } = fixture()
  await session.open()
  const work = session.run(untilCancelled(events))
  await Promise.resolve()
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
  await expect(session.run(async () => {})).rejects.toThrow('unavailable')
  await starting.promise
  expect(session.state.phase).toBe(Phase.Resetting)
  expect(events.slice(-7)).toEqual([
    'joined',
    'root / reject',
    'unlink home/user true',
    'mkdir /home/user',
    'sync',
    'root closed',
    'dispose',
  ])
  reopen.resolve()
  await Promise.all([work, resetting])
  expect(session.state.message).toBe('Home reset.')
  expect(session.state.phase).toBe(Phase.Ready)
  await session.close()
})

test('close during cancellation stops reset before deletion', async () => {
  const { session, events } = fixture()
  await session.open()
  const work = session.run(untilCancelled(events))
  await Promise.resolve()
  await Promise.all([work, session.resetHome(), session.close()])
  expect(session.state.phase).toBe(Phase.Closed)
  expect(events).not.toContain('unlink home/user true')
  expect(events.at(-1)).toBe('dispose')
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
