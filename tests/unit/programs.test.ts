import type { ProgramPackage } from '@waffle-os/runtime/programs'
import { expect, spyOn, test } from 'bun:test'
import { Phase } from '../../src/session/state'
import { fixture } from './fixture'

test('registration completes before admission and determines PATH', async () => {
  const { runtime, session } = fixture()
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  runtime.programs.onDemand = async () => {
    started.resolve()
    await finish.promise
    runtime.programs.path = ['/new/bin', '/bin']
  }
  const boot = session.open()
  await started.promise
  expect(session.state.phase).toBe(Phase.Booting)
  await expect(session.installProgram('python')).rejects.toThrow('unavailable')
  finish.resolve()
  await boot
  expect(session.state.defaults?.env.PATH).toBe('/new/bin:/bin')
  await session.close()
})

test('preload uses the exact registered descriptors, even for a family inside base', async () => {
  const { runtime, session } = fixture()
  const registered: ProgramPackage[] = []
  runtime.programs.onDemand = async (...packages) => {
    registered.push(...packages)
  }
  const preload = spyOn(runtime.programs, 'preload')
  await session.open()
  const descriptors = registered.concat(registered[0]!.packages!)
  expect(descriptors).toHaveLength(10)
  for (const descriptor of descriptors) {
    await session.installProgram(descriptor.name, '/empty')
    expect(preload.mock.calls.at(-1)?.[0]).toBe(descriptor)
  }
  await session.close()
})

test('command lookup follows PATH, reports unknown names and retries the same handle', async () => {
  const { runtime, session } = fixture()
  await session.open()
  let attempts = 0
  const handle = {
    async preload() {
      attempts++
      if (attempts === 1) throw new Error('missing payload')
    },
  }
  runtime.programs.get = (path) => (path === '/bin/python3' ? handle : undefined)
  await expect(session.installProgram('python3', '/usr/bin')).rejects.toThrow('Unknown')
  await expect(session.installProgram('unknown')).rejects.toThrow('unknown')
  await expect(session.installProgram('python3', '/usr/bin:/bin')).rejects.toThrow(
    'missing payload',
  )
  await session.installProgram('python3')
  expect(attempts).toBe(2)
  await session.close()
})

test('Python uses its packaged interpreter and the staged manifest', async () => {
  const { runtime, session } = fixture()
  let python: ProgramPackage | undefined
  runtime.programs.onDemand = async (...packages) => {
    python = packages.find((pkg) => pkg.name === 'python')
  }
  await session.open()
  const requests = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  try {
    await expect(python!.programs[0]!.source!()).rejects.toThrow()
    const urls = requests.mock.calls.map(([url]) => (url instanceof URL ? url.href : url))
    expect(urls).toContain(
      new URL('../assets/python.wasm', import.meta.resolve('@waffle-os/python')).href,
    )
    expect(urls).toContain('file:///python-stdlib.json')
  } finally {
    requests.mockRestore()
    await session.close()
  }
})

test('failed registration disposes the incomplete image before retry', async () => {
  const { runtime, session, events } = fixture()
  const register = runtime.programs.onDemand
  runtime.programs.onDemand = async () => {
    throw new Error('marker conflict')
  }
  await session.open()
  expect(session.state.phase).toBe(Phase.Failed)
  expect(session.state.message).toContain('marker conflict')
  expect(session.listPrograms()).toEqual([])
  expect(events.at(-1)).toBe('dispose')
  runtime.programs.onDemand = register
  await session.open()
  expect(session.state.phase).toBe(Phase.Ready)
  await session.close()
})

test('resetHome and close kill and join an active runCaptured guest', async () => {
  const { runtime, fs, session, events } = fixture()
  fs.resolvePath = async (path: string) => (path === '/bin/loop' ? { kind: 'file' } : undefined)
  const active = () => {
    const started = Promise.withResolvers<void>()
    const settled = Promise.withResolvers<unknown>()
    ;(runtime as unknown as { spawn: unknown }).spawn = () => {
      started.resolve()
      return {
        result: settled.promise,
        kill() {
          events.push('kill')
          settled.resolve({ status: 'signaled', signal: 9 })
        },
      }
    }
    return started.promise
  }

  await session.open()
  const firstStarted = active()
  const firstRun = session.runCaptured('loop', [])
  await firstStarted
  await session.resetHome()
  await firstRun
  expect(events.indexOf('kill')).toBeGreaterThan(-1)
  expect(events.indexOf('kill')).toBeLessThan(events.indexOf('unlink home/user true'))
  expect(session.state.phase).toBe(Phase.Ready)

  events.length = 0
  const secondStarted = active()
  const secondRun = session.runCaptured('loop', [])
  await secondStarted
  await session.close()
  await secondRun
  expect(events.indexOf('kill')).toBeGreaterThan(-1)
  expect(events.indexOf('kill')).toBeLessThan(events.indexOf('dispose'))
  expect(session.state.phase).toBe(Phase.Closed)
})

test('empty PATH segments never search the working directory', async () => {
  const { session, fs, runtime } = fixture()
  await session.open()
  const lookup = spyOn(fs, 'resolvePath')
  const get = spyOn(runtime.programs, 'get')
  await session.runForeground('local', [], { env: { PATH: '' } })
  expect(lookup).not.toHaveBeenCalled()
  await expect(session.installProgram('local', ':/bin::')).rejects.toThrow('Unknown')
  expect(get.mock.calls).toEqual([['/bin/local']])
  await session.close()
})

test('a later preload settling leaves the earlier load visible, including duplicate names', async () => {
  const { session, runtime } = fixture()
  await session.open()
  const first = Promise.withResolvers<void>()
  runtime.programs.preload = () => first.promise
  const active = session.installProgram('base')
  runtime.programs.preload = async () => {}
  await session.installProgram('python')
  expect(session.state.loading).toBe('base')
  await session.installProgram('base')
  expect(session.state.loading).toBe('base')
  first.resolve()
  await active
  expect(session.state.loading).toBeUndefined()
  await session.close()
})
