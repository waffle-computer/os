import { expect, test } from 'bun:test'
import { OwnerLossReason } from '@waffle-os/runtime'
import { FailedLoad, SystemLoad } from '../../src/session/load'
import { Phase, Remedy } from '../../src/session/state'
import { fixture, joining, RELOAD } from './fixture'

function missing(late?: Promise<boolean>) {
  const h = fixture()
  const signals: AbortSignal[] = []
  const original = new TypeError('Network import failed')
  const check = Promise.withResolvers<boolean>()
  const disposed = Promise.withResolvers<void>()
  const dispose = h.runtime.dispose
  h.runtime.dispose = async () => {
    await dispose()
    disposed.resolve()
    throw original
  }
  h.session.observeLoad = async (owner, run, signal) => {
    if (owner !== SystemLoad.Network) return run()
    signals.push(signal)
    signal.addEventListener('abort', () => check.resolve(false), { once: true })
    throw new FailedLoad(original, check.promise, late)
  }
  return { ...h, signals, check, disposed: disposed.promise }
}

test('cleanup starts before a late link and a repeated rejection is reported once', async () => {
  const h = missing()
  const opening = h.session.open()
  await h.disposed
  expect(h.session.state.phase).toBe(Phase.Booting)
  h.check.resolve(true)
  await opening
  const failure = h.session.state
  expect(failure).toMatchObject({
    phase: Phase.Failed,
    remedy: Remedy.Reload,
    message: 'Network import failed.',
  })
  const presence = h.presences[0]!
  const release = presence.holdLeave()
  h.platform.site.reload = async () => {
    h.events.push(RELOAD)
    throw new Error('Navigation refused')
  }
  const reload = h.session.reloadUpdate(failure)
  await presence.leaveCalled
  expect(h.events).not.toContain(RELOAD)
  release()
  await reload
  expect(h.session.state).toMatchObject({
    phase: Phase.Failed,
    remedy: Remedy.Reload,
    detail: 'Navigation refused',
  })
  await h.session.reloadUpdate(failure)
  expect(h.events.filter((e) => e === RELOAD)).toHaveLength(1)
  expect(h.options).toHaveLength(1)
  await h.session.close()
})

test('a different cleanup failure remains in the diagnostic', async () => {
  const h = missing()
  h.runtime.dispose = async () => {
    throw new Error('Another failure')
  }
  h.check.resolve(true)
  await h.session.open()
  expect(h.session.state).toMatchObject({
    remedy: Remedy.Reload,
    message: 'Network import failed. Could not close the workspace. Another failure.',
  })
  await h.session.close()
})

test('a close during a stalled verification aborts the check and owns settlement', async () => {
  const h = missing()
  const opening = h.session.open()
  await h.disposed
  await h.session.close()
  await opening
  h.check.resolve(true)
  expect(h.session.state.phase).toBe(Phase.Closed)
  expect(h.events).not.toContain(RELOAD)
})

test('a confirmed loss during disposal takes priority over a verified miss', async () => {
  const h = missing()
  const opening = h.session.open()
  await h.disposed
  h.fs.onOwnershipLost!({ reason: OwnerLossReason.StorageLost, message: 'Workspace cleared' })
  h.check.resolve(true)
  await opening
  expect(h.session.state).toMatchObject({ phase: Phase.Failed, remedy: Remedy.StartFresh })
  expect(h.events).not.toContain(RELOAD)
  await h.session.close()
})

test('a follower can fail after the original open promise has settled', async () => {
  const h = missing()
  const { presence, opened } = await joining(h)
  presence.follow()
  await opened
  expect(h.session.state.phase).toBe(Phase.Following)
  const failed = Promise.withResolvers<void>()
  h.session.onChange = (state) => {
    if (state.phase === Phase.Failed) failed.resolve()
  }
  presence.start()
  await h.disposed
  h.check.resolve(true)
  await failed.promise
  expect(h.session.state.remedy).toBe(Remedy.Reload)
  expect(h.events).not.toContain(RELOAD)
  await h.session.close()
})

test('another leader superseding a stalled probe cannot inherit the failed boot', async () => {
  const h = missing()
  const { presence, opened } = await joining(h)
  presence.start()
  await h.disposed
  presence.follow()
  h.check.resolve(true)
  await opened
  expect(h.session.state.phase).toBe(Phase.Following)
  expect(h.session.state.remedy).toBeUndefined()
  await h.session.close()
  expect(h.events).not.toContain(RELOAD)
})

/** The boot has failed and says so, while the check of its file goes on. */
async function failedWhileChecking() {
  const late = Promise.withResolvers<boolean>()
  const h = missing(late.promise)
  h.check.resolve(false)
  await h.session.open()
  expect(h.session.state.phase).toBe(Phase.Failed)
  expect(h.session.state.remedy).not.toBe(Remedy.Reload)
  const prove = async () => {
    late.resolve(true)
    await Bun.sleep(0)
  }
  return { ...h, prove }
}

test('a late proof adds the reload to a failure already shown', async () => {
  const h = await failedWhileChecking()
  const { message } = h.session.state
  await h.prove()
  expect(h.session.state).toMatchObject({ phase: Phase.Failed, remedy: Remedy.Reload, message })
  await h.session.close()
})

test('the next boot and a close cancel the check, and its answer changes nothing', async () => {
  const retried = await failedWhileChecking()
  expect(retried.signals[0]?.aborted).toBe(false)
  retried.session.observeLoad = undefined
  await retried.session.open()
  expect(retried.signals[0]?.aborted).toBe(true)
  const next = retried.session.state
  await retried.prove()
  expect(retried.session.state).toBe(next)
  await retried.session.close()

  const closed = await failedWhileChecking()
  await closed.session.close()
  expect(closed.signals[0]?.aborted).toBe(true)
  await closed.prove()
  expect(closed.session.state.phase).toBe(Phase.Closed)
})
