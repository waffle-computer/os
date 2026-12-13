import type { ProgramHandle } from '@waffle-os/runtime/programs'
import { expect, test } from 'bun:test'
import type { Progress } from '../../src/session/preload'
import { Phase, Stage, type BootEvent } from '../../src/session/state'
import { fixture } from './fixture'

function image(names: string[], load: (name: string) => Promise<void>) {
  const { session, runtime } = fixture()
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
  runtime.programs.status = () => handles
  return session
}

test('boot reports completed stages and waits for actual registration and downloads', async () => {
  const gate = Promise.withResolvers<void>()
  const loading = Promise.withResolvers<void>()
  const session = image(['ls'], () => {
    loading.resolve()
    return gate.promise
  })
  const events: BootEvent[] = []
  session.onBoot = (event) => events.push(event)
  const opening = session.open({})
  await loading.promise
  expect(session.state.phase).toBe(Phase.Booting)
  expect(events.map((event) => event.stage)).toEqual([
    Stage.Preflight,
    Stage.Storage,
    Stage.Mounts,
    Stage.Programs,
    Stage.Preload,
  ])
  expect(events[2]).toMatchObject({ paths: ['/bin', '/usr', '/Lib', '/cross-build'] })
  expect(events[3]).toMatchObject({ total: 1 })
  expect(events[4]).toMatchObject({ progress: { completed: 0, current: 'ls' } })
  gate.resolve()
  await opening
  expect(events.at(-1)).toMatchObject({
    stage: Stage.Ready,
    skipped: false,
    progress: { completed: 1, failed: 0 },
  })
  expect(session.state.phase).toBe(Phase.Ready)
  await session.close()
})

test('bounded preload starts essentials first, reuses loaded handles and retries failures', async () => {
  const calls: string[] = []
  const updates: Progress[] = []
  const gate = Promise.withResolvers<void>()
  const session = image(['python', 'wc', 'rg', 'cat', 'ls'], async (name) => {
    calls.push(name)
    await gate.promise
    if (name === 'rg' && calls.length <= 5) throw new Error('missing')
  })
  await session.open()
  const pass = session.preloadDefaults({ concurrency: 2, onProgress: (p) => updates.push(p) })
  expect(calls).toEqual(['ls', 'cat'])
  gate.resolve()
  expect(await pass).toMatchObject({ completed: 4, total: 5, failed: 1, cached: 0 })
  expect(calls).toEqual(['ls', 'cat', 'rg', 'wc', 'python'])
  expect(updates[0]).toMatchObject({ completed: 0, current: 'ls' })
  expect(updates.at(-1)).toMatchObject({ completed: 4, failed: 1 })
  expect(await session.preloadDefaults()).toMatchObject({ completed: 5, failed: 0, cached: 4 })
  expect(calls.slice(5)).toEqual(['rg'])
  await expect(session.preloadDefaults({ concurrency: 0 })).rejects.toThrow('positive integer')
  await session.close()
})

for (const action of ['skip', 'close', 'reset'] as const) {
  test(`${action} stops admission and progress without waiting on a blocked handle`, async () => {
    const calls: string[] = []
    const updates: Progress[] = []
    const gate = Promise.withResolvers<void>()
    const stop = new AbortController()
    const session = image(['ls', 'cat', 'echo', 'touch', 'python'], async (name) => {
      calls.push(name)
      await gate.promise
    })
    await session.open()
    const pass = session.preloadDefaults({
      signal: stop.signal,
      onProgress: (p) => updates.push(p),
    })
    expect(calls).toEqual(['ls', 'cat', 'echo', 'touch'])
    if (action === 'skip') stop.abort()
    if (action === 'close') await session.close()
    if (action === 'reset') await session.resetHome()
    expect(await pass).toMatchObject({ completed: 0, failed: 0, total: 5 })
    gate.reject(new Error('late failure'))
    await session.close()
    expect(calls).toHaveLength(4)
    expect(updates).toHaveLength(4)
  })
}
