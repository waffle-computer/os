import { expect, test, spyOn } from 'bun:test'
import { Errno, VfsErrnoError } from '@waffle-os/runtime'
import { fixture } from './fixture'
import { Phase } from '../../src/session/state'

test('resetHome and close kill and join an active runCaptured guest', async () => {
  const { runtime, fs, session, events } = fixture()
  fs.stat = async (path: string) => (path === '/bin/loop' ? { kind: 'file' } : undefined)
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
  const { session, fs } = fixture()
  await session.open()
  const lookup = spyOn(fs, 'stat')

  await session.runForeground('local', [], { env: { PATH: '' } })
  expect(lookup).not.toHaveBeenCalled()
  await expect(session.installProgram('local')).rejects.toThrow('Unknown')

  await session.close()
})

for (const code of [Errno.ENOTDIR, Errno.ELOOP]) {
  test('logical cwd and PATH skip bad prefixes ' + code, async () => {
    const { session, fs } = fixture()
    await session.open()
    fs.stat = async (path) => {
      if (path.startsWith('/bad')) throw new VfsErrnoError(code)
      return { kind: path === '/usr/bin/ls' ? 'file' : 'dir' }
    }
    for (const path of ['/bad', '/bad/..', '/usr/bin/ls/..', '/.waffle/images/id', ''])
      await expect(session.resolveDirectory(path)).rejects.toThrow('Not a directory')
    expect(await session.resolveDirectory('/usr//bin/./..')).toBe('/usr')
    expect(await session.resolveDirectory('../../..', '/usr/bin')).toBe('/')
    const lookup = spyOn(fs, 'stat')
    const result = await session.runForeground('missing', [], { env: { PATH: '/bad:/ok' } })
    expect(result.kind).toBe('start-failed')
    expect(lookup.mock.calls.map((call) => call[0])).toEqual(['/bad/missing', '/ok/missing'])
    await session.close()
  })
}
