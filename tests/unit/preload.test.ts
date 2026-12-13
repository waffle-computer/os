import type { ProgramHandle } from '@waffle-os/runtime/programs'
import { expect, test } from 'bun:test'
import type { Progress } from '../../src/session/preload'
import { Consent, Phase, Stage, type BootEvent } from '../../src/session/state'
import { fixture } from './fixture'

function image(names: string[], load: (name: string) => Promise<void>) {
  const app = fixture()
  const loaded = new Set<string>()
  const handles = names.map((name): ProgramHandle => ({
    name,
    path: '/bin/' + name,
    aliases: [],
    mode: 'onDemand',
    get state() {
      return { kind: loaded.has(name) ? 'loaded' : 'registered' } as const
    },
    async preload() {
      await load(name)
      loaded.add(name)
    },
    async remove() {},
  }))
  app.runtime.programs.status = () => handles
  return app
}

test('registration publishes ready before a shared background pass starts', async () => {
  const gate = Promise.withResolvers<void>()
  const phases: Phase[] = []
  const { session, events } = image(['ls'], () => {
    phases.push(session.state.phase)
    return gate.promise
  })
  const boot: BootEvent[] = []
  session.onBoot = (event) => boot.push(event)
  await session.open()
  expect(session.state.phase).toBe(Phase.Ready)
  expect(boot.map((event) => event.stage)).toEqual([
    Stage.Preflight,
    Stage.Storage,
    Stage.Mounts,
    Stage.Programs,
    Stage.Ready,
  ])
  expect(boot[2]).toMatchObject({ paths: ['/bin', '/usr', '/Lib', '/cross-build'] })
  expect(boot[3]).toMatchObject({ total: 1 })
  expect(await session.status()).toMatchObject({ loaded: 0, total: 1, preloading: true })
  const pass = session.preloadDefaults()
  const joined = session.preloadDefaults()
  await session.checkpoint()
  expect(events.at(-1)).toBe('flush')
  expect(await session.run(async () => 'done')).toBe('done')
  expect(phases).toEqual([Phase.Ready])
  gate.resolve()
  expect(await pass).toMatchObject({ completed: 1, failed: 0 })
  expect(await joined).toBe(await pass)
  expect(await session.status()).toMatchObject({ loaded: 1, total: 1, preloading: false })
  await session.close()
})

test('bounded preload starts essentials first, reuses loaded handles and retries failures', async () => {
  const calls: string[] = []
  const updates: Progress[] = []
  const gate = Promise.withResolvers<void>()
  const { session } = image(['python', 'wc', 'rg', 'cat', 'ls'], async (name) => {
    calls.push(name)
    await gate.promise
    if (name === 'rg' && calls.length <= 5) throw new Error('missing')
  })
  await session.open({ preload: false })
  expect(calls).toEqual([])
  expect((await session.status()).preloading).toBe(false)
  const pass = session.preloadDefaults({ concurrency: 2, onProgress: (p) => updates.push(p) })
  expect(calls).toEqual(['ls', 'cat'])
  gate.resolve()
  expect(await pass).toMatchObject({ completed: 4, total: 5, failed: 1, cached: 0 })
  expect(await session.status()).toMatchObject({ preloading: false, preloadFailures: 1 })
  expect(calls).toEqual(['ls', 'cat', 'rg', 'wc', 'python'])
  expect(updates[0]).toMatchObject({ completed: 0, current: 'ls' })
  expect(updates.at(-1)).toMatchObject({ completed: 4, failed: 1 })
  expect(await session.preloadDefaults()).toMatchObject({ completed: 5, failed: 0, cached: 4 })
  expect((await session.status()).preloadFailures).toBe(0)
  expect(calls.slice(5)).toEqual(['rg'])
  await expect(session.preloadDefaults({ concurrency: 0 })).rejects.toThrow('positive integer')
  await session.close()
})

test('aborting an explicit pass stops progress and releases its waiters', async () => {
  const gate = Promise.withResolvers<void>()
  const stop = new AbortController()
  const updates: Progress[] = []
  const { session } = image(['ls'], () => gate.promise)
  await session.open({ preload: false })
  let joined: Promise<Progress> | undefined
  const pass = session.preloadDefaults({
    signal: stop.signal,
    onProgress: (p) => {
      updates.push(p)
      joined ??= session.preloadDefaults()
    },
  })
  stop.abort()
  expect(await pass).toMatchObject({ completed: 0, failed: 0 })
  expect(await joined).toBe(await pass)
  gate.reject(new Error('late failure'))
  await session.close()
  expect(updates).toHaveLength(1)
})

for (const action of ['close', 'reset', 'takeover'] as const) {
  test(`${action} retires a blocked background pass without waiting for downloads`, async () => {
    const calls: string[] = []
    const gate = Promise.withResolvers<void>()
    const names = ['ls', 'cat', 'echo', 'touch', 'python']
    const { session, fs, release, events } = image(names, (name) => {
      calls.push(name)
      return gate.promise
    })
    await session.open()
    const pass = session.preloadDefaults()
    expect(calls).toEqual(names.slice(0, 4))
    if (action === 'takeover') {
      expect(await release()).toBe(Consent.Release)
      fs.ownershipLost = true
      fs.onOwnershipLost!()
    }
    if (action === 'reset') await session.resetHome({ preload: false })
    else await session.close()
    expect(events).toContain('dispose')
    expect(await pass).toMatchObject({ completed: 0, failed: 0, total: 5 })
    gate.reject(new Error('late failure'))
    if (action === 'reset')
      expect(await session.status()).toMatchObject({ preloading: false, preloadFailures: 0 })
    if (action === 'takeover') expect(session.state.ownershipLost).toBe(true)
    await session.close()
    expect(calls).toEqual(names.slice(0, 4))
  })
}
