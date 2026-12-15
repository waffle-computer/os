import { afterEach, expect, test, spyOn } from 'bun:test'
import {
  Errno,
  VfsErrnoError,
  type RuntimeTerminal,
  type SpawnCommandOptions,
} from '@waffle-os/runtime'
import {
  imagePath,
  Link,
  Mode,
  ShellFamily,
  type Image,
  type Unit,
} from '../../src/session/catalog'
import { digest, Kind, stat } from '../../src/session/disk'
import { Exit, LeaderExit } from '../../src/session/foreground'
import { selection } from '../../src/session/ownership'
import { isSystemShellUnit } from '../../src/session/programs'
import { Provisioner } from '../../src/session/provision'
import { Phase } from '../../src/session/state'
import { fixture } from './fixture'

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

async function syntheticUnit(
  name: string,
  family: string,
  aliases: readonly string[],
  seed: number,
): Promise<{ unit: Unit; bytes: Uint8Array }> {
  const bytes = Uint8Array.of(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, seed)
  const sha256 = await digest(bytes)
  const target = '/usr/bin/' + name
  const unit: Unit = {
    name,
    family,
    base: family === 'base',
    file: { path: target, mode: Mode.Executable, bytes: bytes.length, sha256 },
    links: aliases.map((path) => ({ path, target, kind: Link.Hard })),
    receipt: {
      version: 1,
      profile: 'ordinary',
      fork: 'continuation',
      revision: 5,
      interruptRevision: 43,
      outputSha256: sha256,
    } as unknown as Unit['receipt'],
  }
  return { unit, bytes }
}

async function shellFixture() {
  const dash = await syntheticUnit(
    ShellFamily.Dash,
    ShellFamily.Dash,
    ['/bin/dash', '/bin/sh', '/usr/bin/sh'],
    1,
  )
  const bash = await syntheticUnit(ShellFamily.Bash, ShellFamily.Bash, ['/bin/bash'], 2)
  const grep = await syntheticUnit('grep', 'grep', ['/bin/grep'], 3)
  const payloads = new Map<string, Uint8Array>([
    ['https://unit.test/dash.wasm', dash.bytes],
    ['https://unit.test/bash.wasm', bash.bytes],
    ['https://unit.test/grep.wasm', grep.bytes],
  ])
  const image: Image = {
    id: 'a'.repeat(64),
    release: 'test-shells',
    host: 8,
    units: [dash.unit, bash.unit, grep.unit],
    urls: {
      dash: 'https://unit.test/dash.wasm',
      bash: 'https://unit.test/bash.wasm',
      grep: 'https://unit.test/grep.wasm',
    },
    archiveUrl: 'https://unit.test/python-stdlib.tgz',
    archive: {
      cpython: '0'.repeat(40),
      argv0: '/cross-build/wasm32-wasip1/python.wasm',
      sha256: '0'.repeat(64),
      compressedBytes: 0,
      tarBytes: 0,
      payloadFiles: 0,
      payloadBytes: 0,
    },
  }
  const app = fixture(image)
  app.fs.stat = async (path: string) => {
    const root = await (await app.disk).root('/', { symlinks: 'reject' })
    try {
      const { id } = await selection(root)
      if (!id) return undefined
      const info = await stat(root, imagePath(id) + path)
      return info ? { kind: info.kind } : undefined
    } finally {
      await root.close()
    }
  }
  const calls: { path: string; args: readonly string[]; options: SpawnCommandOptions }[] = []
  Object.assign(app.runtime, {
    openTerminal(): RuntimeTerminal {
      const channel = new TransformStream<Uint8Array, Uint8Array>()
      return {
        output: channel.readable,
        resize() {},
        write: (bytes) => bytes.length,
        writable: async () => {},
        close() {
          void channel.writable.close().catch(() => {})
        },
      }
    },
    spawn(path: string, args: readonly string[], options: SpawnCommandOptions) {
      calls.push({ path, args, options })
      const exit = { kind: 'exited', code: 0, status: 0 }
      return {
        result: Promise.resolve({ exit }),
        kill: () => Promise.resolve({ exit: null, stopRequested: 'kill' }),
      }
    },
  })
  return { ...app, dash: dash.unit, bash: bash.unit, grep: grep.unit, payloads, calls }
}

function requestUrl(input: Parameters<typeof fetch>[0]) {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

const activeFetchSpies = new Set<ReturnType<typeof spyOn>>()
afterEach(() => {
  for (const spy of activeFetchSpies) spy.mockRestore()
  activeFetchSpies.clear()
})

function mockFetch(handler: (url: string, signal?: AbortSignal | null) => Promise<Response>) {
  const fn = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      handler(requestUrl(input), init?.signal),
    { preconnect: globalThis.fetch.preconnect },
  )
  const spy = spyOn(globalThis, 'fetch').mockImplementation(fn)
  activeFetchSpies.add(spy)
  return spy
}

function servePayload(payloads: ReadonlyMap<string, Uint8Array>, url: string) {
  const bytes = payloads.get(url)
  if (!bytes) return new Response(null, { status: 404 })
  return new Response(new Uint8Array(bytes), { status: 200 })
}

function waitForHold(hold: Promise<void>, signal?: AbortSignal | null) {
  return new Promise<void>((resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    void hold.then(resolve)
  })
}

async function waitForInstalled(session: ReturnType<typeof fixture>['session'], count: number) {
  for (let i = 0; i < 200; i++) {
    if ((await session.status()).installed === count) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function expectRejection(promise: Promise<unknown>, match: string) {
  let caught: unknown
  try {
    await promise
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(Error)
  expect(caught instanceof Error ? caught.message : '').toContain(match)
}

test('isSystemShellUnit recognizes dash and bash families only', async () => {
  const { dash, bash, grep } = await shellFixture()
  expect(isSystemShellUnit(dash)).toBe(true)
  expect(isSystemShellUnit(bash)).toBe(true)
  expect(isSystemShellUnit(grep)).toBe(false)
})

test('foreground system shells pass onLeaderExit stop while captured and sibling non-shell commands keep default', async () => {
  const { session, payloads, calls } = await shellFixture()
  const fetchSpy = mockFetch(async (url) => servePayload(payloads, url))
  try {
    await session.open()
    const sibling = session.createTerminalChannel()
    for (const command of [
      'dash',
      '/bin/dash',
      '/bin/sh',
      '/usr/bin/sh',
      'bash',
      '/bin/bash',
      '/usr/bin/bash',
    ]) {
      expect(await session.runForeground(command, ['-i'])).toMatchObject({
        kind: Exit.Exited,
        code: 0,
      })
    }
    expect(await sibling.runForeground('grep', ['a'])).toMatchObject({ kind: Exit.Exited, code: 0 })
    expect((await session.runCaptured('dash', ['-c', 'true'])).exit).toMatchObject({ code: 0 })
    expect((await session.runCaptured('/bin/sh', ['-c', 'true'])).exit).toMatchObject({ code: 0 })
    expect((await session.runCaptured('bash', ['-c', 'true'])).exit).toMatchObject({ code: 0 })

    expect(calls.slice(0, 7).every((call) => call.options.onLeaderExit === LeaderExit.Stop)).toBe(
      true,
    )
    expect('onLeaderExit' in calls[7]!.options).toBe(false)
    expect(calls.slice(8).every((call) => !('onLeaderExit' in call.options))).toBe(true)
    sibling.dispose()
  } finally {
    fetchSpy.mockRestore()
    await session.close()
  }
})

for (const shellCommand of ['dash', '/bin/sh', 'bash'] as const) {
  test(`launching ${shellCommand} joins all pending units even when the shell itself is installed, and honours cancellation`, async () => {
    const { session, payloads, calls, fs } = await shellFixture()
    const holdGrep = Promise.withResolvers<void>()
    const grepRequested = Promise.withResolvers<void>()
    const fetchSpy = mockFetch(async (url, signal) => {
      if (url.endsWith('/grep.wasm')) {
        grepRequested.resolve()
        await waitForHold(holdGrep.promise, signal)
      }
      return servePayload(payloads, url)
    })
    const waitEntries: Array<ReturnType<typeof Promise.withResolvers<void>>> = []
    const origWait = Provisioner.prototype.wait
    const waitSpy = spyOn(Provisioner.prototype, 'wait').mockImplementation(function (
      this: Provisioner,
      units,
      signal,
    ) {
      waitEntries.shift()?.resolve()
      return origWait.call(this, units, signal)
    })
    const nextWaitEntered = () => {
      const entered = Promise.withResolvers<void>()
      waitEntries.push(entered)
      return entered.promise
    }
    try {
      await session.open()
      await grepRequested.promise
      await waitForInstalled(session, 2)
      expect((await session.status()).installed).toBe(2)
      expect((await fs.stat('/usr/bin/dash'))?.kind).toBe(Kind.File)
      expect((await fs.stat('/usr/bin/bash'))?.kind).toBe(Kind.File)
      expect(await fs.stat('/usr/bin/grep')).toBeUndefined()

      // Cancel a waiting foreground shell launch before grep publishes: no PTY attached.
      const fgAbortWait = nextWaitEntered()
      const abortedLaunch = session.runForeground(shellCommand, ['-c', 'echo hi | grep hi'])
      await fgAbortWait
      expect(session.attached).toBe(false)
      session.cancelLaunch()
      expect(await abortedLaunch).toEqual({ kind: Exit.Cancelled })
      expect(calls).toHaveLength(0)

      // Cancel a waiting captured shell launch cleanly via caller AbortSignal.
      const controller = new AbortController()
      const capAbortWait = nextWaitEntered()
      const capturedAbort = session.runCaptured(shellCommand, ['-c', 'echo hi | grep hi'], {
        signal: controller.signal,
      })
      await capAbortWait
      controller.abort(new Error('caller cancelled'))
      await expectRejection(capturedAbort, 'caller cancelled')
      expect(calls).toHaveLength(0)

      // Start foreground + captured shell launches; neither spawns until grep publishes.
      const fgPendingWait = nextWaitEntered()
      const pendingFg = session.runForeground(shellCommand, ['-c', 'echo hi | grep hi'])
      await fgPendingWait
      const capPendingWait = nextWaitEntered()
      const pendingCap = session.runCaptured(shellCommand, ['-c', 'echo hi | grep hi'])
      await capPendingWait
      expect(session.attached).toBe(false)
      expect(calls).toHaveLength(0)

      holdGrep.resolve()
      expect(await pendingFg).toMatchObject({ kind: Exit.Exited, code: 0 })
      expect((await pendingCap).exit).toMatchObject({ kind: Exit.Exited, code: 0 })
      expect((await session.status()).installed).toBe(3)
      expect((await fs.stat('/usr/bin/grep'))?.kind).toBe(Kind.File)
      expect(calls).toHaveLength(2)
    } finally {
      holdGrep.resolve()
      waitSpy.mockRestore()
      fetchSpy.mockRestore()
      await session.close()
    }
  })
}

test('launching an uninstalled shell still waits for all remaining units after the shell publishes', async () => {
  const { session, payloads, calls } = await shellFixture()
  const holdDash = Promise.withResolvers<void>()
  const holdGrep = Promise.withResolvers<void>()
  const dashRequested = Promise.withResolvers<void>()
  const fetchSpy = mockFetch(async (url, signal) => {
    if (url.endsWith('/dash.wasm')) {
      dashRequested.resolve()
      await waitForHold(holdDash.promise, signal)
    }
    if (url.endsWith('/grep.wasm')) await waitForHold(holdGrep.promise, signal)
    return servePayload(payloads, url)
  })
  try {
    await session.open()
    await dashRequested.promise
    const pending = session.runForeground('/bin/sh', ['-c', 'echo hi | grep hi'])
    holdDash.resolve()
    await waitForInstalled(session, 2)
    expect(session.attached).toBe(false)
    expect(calls).toHaveLength(0)
    holdGrep.resolve()
    expect(await pending).toMatchObject({ kind: Exit.Exited, code: 0 })
    expect((await session.status()).installed).toBe(3)
    expect(calls).toHaveLength(1)
  } finally {
    holdDash.resolve()
    holdGrep.resolve()
    fetchSpy.mockRestore()
    await session.close()
  }
})

const GrepMode = { Hold: 'hold', Fail: 'fail', Ok: 'ok' } as const
type GrepModeValue = (typeof GrepMode)[keyof typeof GrepMode]

test('shell launch after partial pinned reset resumes missing downloads and surfaces failures for retry', async () => {
  const { session, payloads, calls, fs } = await shellFixture()
  const holdGrep = Promise.withResolvers<void>()
  const grepRequested = Promise.withResolvers<void>()
  let grepMode: GrepModeValue = GrepMode.Hold
  let grepFetches = 0
  async function fetchGrep(signal?: AbortSignal | null) {
    grepFetches++
    if (grepMode === GrepMode.Hold) {
      grepRequested.resolve()
      await waitForHold(holdGrep.promise, signal)
    }
    if (grepMode === GrepMode.Fail) return new Response(null, { status: 503 })
    return servePayload(payloads, 'https://unit.test/grep.wasm')
  }
  const fetchSpy = mockFetch(async (url, signal) => {
    if (url.endsWith('/grep.wasm')) return fetchGrep(signal)
    return servePayload(payloads, url)
  })
  try {
    await session.open()
    await grepRequested.promise
    await waitForInstalled(session, 2)
    const before = await session.status()
    expect(before.installed).toBe(2)

    // Reset home pins the partial generation (2/3 installed) and does not auto-fetch grep.
    await session.resetHome()
    const afterReset = await session.status()
    expect(afterReset.generation).toBe(before.generation)
    expect(afterReset.installed).toBe(2)
    expect(grepFetches).toBe(1)

    // Explicit shell launch resumes downloading missing grep and surfaces failure cleanly.
    grepMode = GrepMode.Fail
    await expectRejection(
      session.runForeground('/bin/sh', ['-c', 'echo hi | grep hi']),
      'Download failed (503)',
    )
    expect(grepFetches).toBe(2)
    expect(calls).toHaveLength(0)

    // Retrying the shell launch after the failure resolves downloads grep and spawns cleanly.
    grepMode = GrepMode.Ok
    expect(await session.runForeground('/bin/sh', ['-c', 'echo hi | grep hi'])).toMatchObject({
      kind: Exit.Exited,
      code: 0,
    })
    expect(grepFetches).toBe(3)
    expect((await session.status()).installed).toBe(3)
    expect((await fs.stat('/usr/bin/grep'))?.kind).toBe(Kind.File)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.options.onLeaderExit).toBe(LeaderExit.Stop)
  } finally {
    holdGrep.resolve()
    fetchSpy.mockRestore()
    await session.close()
  }
})
