import { expect, test } from 'bun:test'
import { siteData, StorageRepair } from '../../src/session/site-data'
import { Phase } from '../../src/session/state'
import { fixture } from './fixture'
import { Site } from './site'

async function heldClear() {
  const site = new Site()
  const harness = fixture()
  harness.platform.site = siteData(site.host)
  const other = siteData(site.host)
  const { signal } = new AbortController()
  expect(await other.repairStorage(signal)).toBe(StorageRepair.HoldsFiles)
  const sent = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const { fetch } = site.host
  site.host.fetch = async (path, options) => {
    sent.resolve()
    await gate.promise
    return fetch(path, options)
  }
  const clearing = other.eraseStorage(signal)
  await sent.promise
  const opening = harness.session.open()
  await site.queued.promise
  return { ...harness, site, opening, clearing, release: gate.resolve }
}

test('a boot behind an erase cannot revoke consent or create a runtime until the POST settles', async () => {
  const { session, site, options, opening, clearing, release } = await heldClear()
  expect(session.state.phase).toBe(Phase.Booting)
  expect(site.local?.size).toBe(1)
  expect(options).toHaveLength(0)
  release()
  expect(await clearing).toBe(StorageRepair.Cleared)
  await opening
  expect(session.state.phase).toBe(Phase.Ready)
  expect(site.local?.size).toBe(0)
  expect(options).toHaveLength(1)
  await session.close()
})

test('closing cancels a queued startup before the clearing tab answers', async () => {
  const { session, options, opening, clearing, release } = await heldClear()
  await session.close()
  await opening
  expect(session.state.phase).toBe(Phase.Closed)
  release()
  await clearing
  expect(options).toHaveLength(0)
  await session.open()
  expect(session.state.phase).toBe(Phase.Ready)
  await session.close()
})

test('following a leader cancels a queued boot without opening the disk', async () => {
  const { session, options, presences, opening, clearing, release } = await heldClear()
  presences[0]!.follow()
  await opening
  expect(session.state.phase).toBe(Phase.Following)
  release()
  await clearing
  expect(options).toHaveLength(0)
  await session.close()
})

test('an inaccessible erase ticket prevents a boot from writing behind a stale prompt', async () => {
  const site = new Site()
  const { platform, session, options } = fixture()
  platform.site = siteData(site.host)
  const other = siteData(site.host)
  const { signal } = new AbortController()
  expect(await other.repairStorage(signal)).toBe(StorageRepair.HoldsFiles)
  const local = site.local
  site.local = undefined
  await session.open()
  expect(session.state.phase).toBe(Phase.Failed)
  expect(options).toHaveLength(0)
  site.local = local
  await session.open()
  expect(session.state.phase).toBe(Phase.Ready)
  await session.close()
  await site.released()
  expect(await other.eraseStorage(signal)).toBe(StorageRepair.Running)
  expect(site.requests).toEqual([])
})

test('a refused lock fails the boot before runtime creation and permits a retry', async () => {
  const site = new Site()
  site.lockFailure = new Error('Lock denied')
  const { session, platform, options } = fixture()
  platform.site = siteData(site.host)
  await session.open()
  expect(session.state.phase).toBe(Phase.Failed)
  expect(session.state.message).toContain('Lock denied')
  expect(options).toHaveLength(0)
  site.lockFailure = undefined
  await session.open()
  expect(session.state.phase).toBe(Phase.Ready)
  await session.close()
})

test('the lock granted as leadership ends is released without creating a runtime', async () => {
  const { session, platform, presences, options } = fixture()
  const grant = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  platform.site.acquire = async () => {
    await grant.promise
    presences[0]!.follow()
    return released.resolve
  }
  const opening = session.open()
  grant.resolve()
  await opening
  await released.promise
  expect(session.state.phase).toBe(Phase.Following)
  expect(options).toHaveLength(0)
  await session.close()
})

test('each boot holds one lock through disposal, including failed starts', async () => {
  const { session, platform, events, fs } = fixture()
  const acquired = 'acquired'
  const released = 'released'
  const created = 'created'
  const { createRuntime } = platform
  platform.site.acquire = async () => {
    events.push(acquired)
    return () => void events.push(released)
  }
  platform.createRuntime = (config) => {
    events.push(created)
    return createRuntime(config)
  }
  const ready = fs.ready.bind(fs)
  fs.ready = async () => {
    fs.ready = ready
    throw new Error('failed before Ready')
  }
  await session.open()
  expect(session.state.phase).toBe(Phase.Failed)
  for (let n = 0; n < 2; n++) {
    await session.open()
    expect(session.state.phase).toBe(Phase.Ready)
    await Promise.all([session.close(), session.close()])
  }
  const complete = [acquired, created, 'dispose', released]
  expect(events.filter((event) => complete.includes(event))).toEqual(
    [acquired, created, 'dispose', released].concat(complete, complete),
  )
})

test('creation throwing still releases the grant once', async () => {
  const { session, platform } = fixture()
  let releases = 0
  platform.site.acquire = async () => () => void releases++
  platform.createRuntime = () => {
    throw new Error('creation failed')
  }
  await session.open()
  expect(session.state.phase).toBe(Phase.Failed)
  await session.close()
  expect(releases).toBe(1)
})

test('a late grant from an abandoned start never disposes the successor', async () => {
  const { session, platform, presences, events, options } = fixture()
  const waiting = Promise.withResolvers<void>()
  const grant = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const { acquire } = platform.site
  platform.site.acquire = async () => {
    platform.site.acquire = acquire
    waiting.resolve()
    await grant.promise
    return released.resolve
  }
  const first = session.open()
  await waiting.promise
  const presence = presences[0]!
  presence.follow()
  await first
  const running = Promise.withResolvers<void>()
  session.onChange = (state) => {
    if (state.phase === Phase.Ready) running.resolve()
  }
  presence.rejoin()
  await running.promise
  grant.resolve()
  await released.promise
  expect(options).toHaveLength(1)
  expect(events).not.toContain('dispose')
  expect(session.state.phase).toBe(Phase.Ready)
  await session.close()
})
