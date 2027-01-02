import { test, expect, mock } from 'bun:test'
import { BootOutcomeKind, PowerAction } from '@waffle-os/runtime'
import { imagePath, STAMP } from '../../src/session/catalog'
import { decode, encode, rooted } from '../../src/session/disk'
import { messageForOutcome } from '../../src/session/guest-shutdown'
import { DEFAULT_INIT_TOML } from '../../src/session/etc'
import { readManifest } from '../../src/session/inventory'
import { HaltReason, Phase } from '../../src/session/state'
import { checkContext, WORKSPACE } from '../../src/session/storage'
import { fixture, support } from './fixture'
import { useDesktop } from './fixtures/desktop-boot'
import { geometry } from './fixtures/terminal-view'

test('only isolated secure top-level pages may start', () => {
  expect(() => checkContext(false, true, true)).toThrow('secure')
  expect(() => checkContext(true, false, true)).toThrow('isolation')
  expect(() => checkContext(true, true, false)).toThrow('Embedded')
  expect(() => checkContext(true, true, true)).not.toThrow()
})

for (const feature of ['worker', 'sharedArrayBuffer'] as const) {
  test(`missing ${feature} prevents runtime construction`, async () => {
    const { platform, session, options } = fixture()
    platform.probeRuntimeSupport = async () => ({ ...support, [feature]: false })
    await session.open()
    expect(options).toHaveLength(0)
    expect(session.state.phase).toBe(Phase.Failed)
    expect(session.state.message?.toLowerCase()).toContain(feature.toLowerCase())
  })
}

test('one owner boots /sbin/init, seeds /etc, and tears down cleanly', async () => {
  const { session, disk, events, options, boots } = fixture()
  const boot = session.open()
  expect(session.state.phase).toBe(Phase.Booting)
  expect(session.open()).toBe(boot)
  await boot
  expect(session.state.phase).toBe(Phase.Ready)
  expect(boots).toHaveLength(1)
  expect(boots[0]?.executable).toBe('/sbin/init')
  expect(session.attached).toBe(true)
  expect(options[0]?.filesystem).toMatchObject({
    storage: 'opfs',
    name: WORKSPACE,
    onBusy: 'wait',
  })
  // Waiting for the lock leaves no reload grace for the runtime to read.
  expect(options[0]?.workspaceOwnership).not.toHaveProperty('reloadGraceMs')
  expect(options[0]?.preparedReceipts).toEqual([])

  const initToml = await rooted(await disk, async (root) =>
    decode((await root.readFile('etc/init.toml')).bytes),
  )
  expect(initToml).toBe(DEFAULT_INIT_TOML)

  const close = session.close()
  expect(session.close()).toBe(close)
  await close
  await session.close()
  expect(events.slice(-2)).toEqual(['flush', 'dispose'])
  expect(session.state.phase).toBe(Phase.Closed)
})

test('Console boots with only host control and console geometry when graphics are unavailable', async () => {
  const { session, fs, runtime, listeners, boots } = fixture()
  const forbidden = mock(() => {
    throw new Error('Console must not use graphics')
  })
  runtime.network = mock(runtime.network)
  runtime.display = forbidden
  fs.createReadRectsPort = forbidden
  session.resize(geometry.cols, geometry.rows)
  await session.open()
  try {
    expect(session.state.phase).toBe(Phase.Ready)
    expect(boots[0]?.options).toStrictEqual({ console: geometry })
    expect(boots[0]?.extraHandles).toBeEmpty()
    expect(session.canRequestTerminal).toBe(true)
    await expect(session.openWayland()).rejects.toThrow('unavailable')
    expect(listeners).toEqual([{ name: 'waffle-host.sock', closes: 0 }])
    expect(runtime.network).toHaveBeenCalledTimes(1)
    expect(await fs.stat('/run/user')).toBeUndefined()
    expect(forbidden).not.toHaveBeenCalled()
  } finally {
    await session.close()
  }
  expect(listeners[0]?.closes).toBe(1)
})

test('switching the same installed image restores and removes only the Desktop environment', async () => {
  const { session, disk, runtime, boots } = fixture()
  const fs = await disk
  const environment = () =>
    rooted(fs, async (root) => {
      const config = decode((await root.readFile('etc/init.toml')).bytes)
      const { env } = Bun.TOML.parse(config) as { env: Record<string, string> }
      return env
    })
  await session.open()
  const { generation } = await session.status()
  const consoleEnv = await environment()
  expect(consoleEnv).not.toHaveProperty('WAYLAND_DISPLAY')
  expect(consoleEnv).not.toHaveProperty('XDG_RUNTIME_DIR')
  await session.close()

  useDesktop(session)
  await session.open()
  expect((await session.status()).generation).toBe(generation)
  expect(await environment()).toEqual({
    ...consoleEnv,
    WAYLAND_DISPLAY: 'wayland-0',
    XDG_RUNTIME_DIR: '/run/user/1000',
  })
  await session.close()

  session.desktop = undefined
  session.prepareFirstShell = undefined
  Reflect.deleteProperty(runtime, 'display')
  Reflect.deleteProperty(runtime.filesystem, 'createReadRectsPort')
  await session.open()
  expect((await session.status()).generation).toBe(generation)
  expect(await environment()).toEqual(consoleEnv)
  expect(boots.at(-1)?.options).not.toHaveProperty('graphics')
  expect(session.firstShell).toBeUndefined()
  await expect(session.openWayland()).rejects.toThrow('unavailable')
  await session.close()
})

test('boot.result maps power actions and init exit into exact halt reasons', async () => {
  for (const [outcome, expected] of [
    [{ kind: BootOutcomeKind.POWER_ACTION, action: PowerAction.PowerOff }, HaltReason.PowerOff],
    [{ kind: BootOutcomeKind.POWER_ACTION, action: PowerAction.Halt }, HaltReason.Halt],
    [{ kind: BootOutcomeKind.POWER_ACTION, action: PowerAction.Reboot }, HaltReason.Reboot],
    [
      { kind: BootOutcomeKind.INIT_EXITED, exit: { kind: 'exited', code: 7, status: 7 << 8 } },
      HaltReason.InitExited,
    ],
  ] as const) {
    const { session, boots } = fixture()
    const closed = Promise.withResolvers<void>()
    session.onChange = (state) => {
      if (state.phase === Phase.Closed && !state.closing) closed.resolve()
    }
    await session.open()
    boots[0]!.resolveOutcome(outcome)
    await closed.promise
    expect(session.state.haltReason).toBe(expected)
    if (expected === HaltReason.InitExited) {
      expect(session.state.message).toContain('Kernel panic: init exited')
    }
  }
})

test('refuse a fallback backend and dispose before retry', async () => {
  const { session, fs, events } = fixture()
  fs.vfs.storage = 'memory'
  await session.open()
  expect(session.state.phase).toBe(Phase.Failed)
  expect(session.state.message).toContain('OPFS')
  expect(events).toEqual(['ready', 'dispose'])
  fs.vfs.storage = 'opfs'
  await session.open()
  expect(session.state.phase).toBe(Phase.Ready)
  await session.close()
})

test('close abandons startup and joins failed setup exactly once', async () => {
  const { session, fs, events, options } = fixture()
  const pending = Promise.withResolvers<void>()
  fs.ready = async () => {
    const signal = options[0]!.workspaceOwnership!.signal!
    pending.resolve()
    await new Promise<void>((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason)),
    )
  }
  const boot = session.open()
  await pending.promise
  await Promise.all([boot, session.close(), session.close()])
  expect(events).toEqual(['dispose'])
  expect(session.state.phase).toBe(Phase.Closed)
})

test('malformed system inventories report the conflicting manifest path', async () => {
  const { session, disk } = fixture()
  await session.open()
  const { generation } = await session.status()
  await session.close()
  const path = imagePath(generation) + '/' + STAMP
  const record = await rooted(await disk, (root) => readManifest(root, generation))
  const invalid = [
    'truncated{',
    'null',
    'false',
    JSON.stringify({ ...record, files: undefined }),
    JSON.stringify({ ...record, links: {} }),
    JSON.stringify({ ...record, files: [null] }),
    JSON.stringify({ ...record, links: [null] }),
  ]
  for (const value of invalid) {
    const read = await rooted(await disk, async (root) => {
      const file = await root.open(path, { access: 'write', truncate: true })
      await file.write(encode(value))
      await file.close()
      return readManifest(root, generation)
    }).catch((error: unknown) => error)
    expect(read).toEqual(new Error('Unexpected workspace entry at /' + path))
  }
})

test('storageInfo stays off the critical boot path and runs on demand in session.status()', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  let estimateCalls = 0
  let persistedCalls = 0
  const fakeStorage = {
    async estimate() {
      estimateCalls++
      return { usage: 1024, quota: 8192 }
    },
    async persisted() {
      persistedCalls++
      return true
    },
  }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { storage: fakeStorage },
  })
  const { session } = fixture()
  try {
    await session.open()
    expect(session.state.phase).toBe(Phase.Ready)
    expect(estimateCalls).toBe(0)
    expect(persistedCalls).toBe(0)

    const status = await session.status()
    expect(estimateCalls).toBe(1)
    expect(persistedCalls).toBe(1)
    expect(status.storage).toEqual({
      estimate: { usage: 1024, quota: 8192 },
      persisted: true,
    })
  } finally {
    await session.close()
    if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor)
    else delete (globalThis as { navigator?: unknown }).navigator
  }
})

const RejectionTiming = {
  BeforePrepare: 'before prepareImage rejects',
  AfterPrepare: 'after prepareImage rejects',
} as const

test.each(Object.values(RejectionTiming))(
  'prepareImage failure while overlapped network() also rejects %s causes zero unhandled rejections and defers display()',
  async (timing) => {
    const unhandled: unknown[] = []
    const listener = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', listener)

    const prepareGate = Promise.withResolvers<never>()
    const networkGate = Promise.withResolvers<never>()
    let networkStarted = false
    let displayStarted = false
    let networkStartedBeforePrepareSettled = false

    const { session, runtime, events } = fixture(
      undefined,
      async (_runtime, _image, _signal, { onFilesystemReady }) => {
        expect(networkStarted).toBe(false)
        onFilesystemReady()
        networkStartedBeforePrepareSettled = networkStarted
        return prepareGate.promise
      },
    )
    useDesktop(session)
    runtime.network = () => {
      networkStarted = true
      return networkGate.promise
    }
    runtime.display = () => {
      displayStarted = true
      return Promise.reject(new Error('display should not start before network settles'))
    }

    try {
      const opening = session.open()
      await Promise.resolve()
      await Bun.sleep(0)
      expect(networkStarted).toBe(true)
      expect(displayStarted).toBe(false)
      expect(networkStartedBeforePrepareSettled).toBe(true)

      if (timing === RejectionTiming.BeforePrepare) {
        networkGate.reject(new Error('network init failed'))
        await Promise.resolve()
        await Bun.sleep(0)
        prepareGate.reject(new Error('image preparation failed'))
      } else {
        prepareGate.reject(new Error('image preparation failed'))
        await Promise.resolve()
        networkGate.reject(new Error('late network init failed'))
      }

      await opening
      await Promise.resolve()
      await Bun.sleep(0)

      expect(unhandled).toEqual([])
      expect(displayStarted).toBe(false)
      expect(session.state.phase).toBe(Phase.Failed)
      expect(session.state.message).toContain('image preparation failed')
      expect(events).toContain('dispose')
    } finally {
      process.off('unhandledRejection', listener)
      await session.close()
    }
  },
)

test('prepareImage failure aborts overlapped observeLoad warmup signal cleanly', async () => {
  let warmupSignal: AbortSignal | undefined
  const { session } = fixture(
    undefined,
    async (_runtime, _image, _signal, { onFilesystemReady }) => {
      onFilesystemReady()
      throw new Error('prepare failed first')
    },
  )
  session.observeLoad = async (_owner, run, signal) => {
    warmupSignal = signal
    return run()
  }
  await session.open()
  expect(session.state.phase).toBe(Phase.Failed)
  expect(warmupSignal?.aborted).toBe(true)
  await session.close()
})

test('network warmup waits for filesystem.ready() before starting during openWorkspace', async () => {
  const readyGate = Promise.withResolvers<void>()
  const { session, runtime } = fixture()
  const originalReady = runtime.filesystem.ready.bind(runtime.filesystem)
  const originalNetwork = runtime.network.bind(runtime)
  let networkStarted = false
  let readyResolved = false
  let networkSawReady = false

  runtime.filesystem.ready = async () => {
    await readyGate.promise
    await originalReady()
    readyResolved = true
  }
  runtime.network = () => {
    networkStarted = true
    networkSawReady = readyResolved
    return originalNetwork()
  }

  try {
    const opening = session.open()
    await Promise.resolve()
    await Bun.sleep(0)
    expect(networkStarted).toBe(false)

    readyGate.resolve()
    await opening
    expect(session.state.phase).toBe(Phase.Ready)
    expect(networkStarted).toBe(true)
    expect(networkSawReady).toBe(true)
  } finally {
    readyGate.resolve()
    await session.close()
  }
})

test('the desktop reports why PID 1 could not start', () => {
  const message = messageForOutcome({
    kind: BootOutcomeKind.INIT_EXITED,
    exit: { kind: 'start-failed', code: 8, status: null, error: 'ENOEXEC' },
  })
  expect(message).toContain('/sbin/init')
  expect(message).toContain('ENOEXEC')
})

test('a refused Desktop display closes Wayland before retrying the full boot', async () => {
  const { session, runtime, events, boots, listeners } = fixture()
  useDesktop(session)
  const display = runtime.display
  runtime.display = async () => {
    throw new Error('Display unavailable')
  }
  await session.open()
  expect(session.state.phase).toBe(Phase.Failed)
  expect(session.state.message).toContain('Display unavailable')
  expect(boots).toHaveLength(0)
  expect(listeners).toEqual([{ name: 'wayland-0', closes: 1 }])
  expect(events.at(-1)).toBe('dispose')
  await expect(session.openWayland()).rejects.toThrow('unavailable')
  runtime.display = display
  await session.open()
  expect(session.state.phase).toBe(Phase.Ready)
  expect(boots[0]?.options?.graphics).toBeDefined()
  expect(session.firstShell).toBeDefined()
  await session.close()
  expect(listeners.map((listener) => listener.closes)).toEqual([1, 1, 1])
})
