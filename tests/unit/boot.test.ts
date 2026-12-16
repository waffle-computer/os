import { test, expect } from 'bun:test'
import { BootOutcomeKind, Errno, PowerAction, VfsErrnoError, VfsError } from '@waffle-os/runtime'
import { imagePath, STAMP } from '../../src/session/catalog'
import { decode, encode, rooted } from '../../src/session/disk'
import { DEFAULT_INIT_TOML } from '../../src/session/etc'
import { readManifest } from '../../src/session/inventory'
import { HaltReason, Phase, Refusal, Remedy } from '../../src/session/state'
import { checkContext } from '../../src/session/storage'
import { fixture, busy, support } from './fixture'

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
    name: 'waffle-os',
    onBusy: 'error',
  })
  expect(options[0]?.workspaceOwnership?.reloadGraceMs).toBe(1200)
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

for (const reason of Object.values(Refusal)) {
  test(`busy / ${reason} keeps the session busy without opening a second runtime`, async () => {
    const { session, fs, platform, options } = fixture()
    fs.ready = async () => {
      throw busy
    }
    platform.requestTakeover = async (id) => {
      expect(id).toBe('waffle-os')
      return { status: 'busy', reason }
    }
    await session.open()
    expect(session.state.phase).toBe(Phase.Busy)
    await session.takeOver()
    expect(session.state.phase).toBe(Phase.Busy)
    expect(options).toHaveLength(1)
  })
}

const CONTENDED = {
  name: 'NoModificationAllowedError',
  message:
    'Access Handles cannot be created if there is another open Access Handle or Writable stream associated with the same file.',
  file: 'waffle-disks/waffle-os/meta',
}
const handoffTimeout = () =>
  new VfsError(
    'STORAGE_HANDOFF_TIMEOUT',
    'waffle-vfs-opfs',
    `OPFS file ${CONTENDED.file} is still held by another handle after the handoff window (${CONTENDED.name}: ${CONTENDED.message})`,
    { detail: CONTENDED },
  )

async function openThrough(failures: readonly (() => Error)[]) {
  const harness = fixture()
  const ready = harness.fs.ready.bind(harness.fs)
  let attempt = 0
  harness.fs.ready = async () => {
    const failure = failures[attempt++]
    if (failure) throw failure()
    return ready()
  }
  const seen: Phase[] = []
  harness.session.onChange = (state) => seen.push(state.phase)
  await harness.session.open()
  expect(seen).not.toContain(Phase.Busy)
  return harness
}

test('a storage handoff timeout retries once, then reports the browser text without takeover', async () => {
  const { session, options } = await openThrough([handoffTimeout, handoffTimeout])
  expect(options).toHaveLength(2)
  expect(session.state).toMatchObject({
    phase: Phase.Failed,
    code: 'STORAGE_HANDOFF_TIMEOUT',
    detail: `${CONTENDED.name}: ${CONTENDED.message}`,
    remedy: Remedy.Retry,
  })
  expect(session.state.message).toContain(CONTENDED.message)
  expect(session.state.message).not.toContain('held by another tab')
})

test('a storage handoff timeout that clears on the automatic retry boots', async () => {
  const { session, options } = await openThrough([handoffTimeout])
  expect(options).toHaveLength(2)
  expect(session.state.phase).toBe(Phase.Ready)
  await session.close()
})

test('an EIO at startup fails at once with the browser text', async () => {
  const text = `OPFS file ${CONTENDED.file} could not be opened (InvalidStateError: An attempt was made to use an object that is not, or is no longer, usable)`
  const { session, options } = await openThrough([() => new VfsErrnoError(Errno.EIO, text)])
  expect(options).toHaveLength(1)
  expect(session.state).toMatchObject({
    phase: Phase.Failed,
    code: 'IO_ERROR',
    detail: text,
    remedy: Remedy.Retry,
  })
  expect(session.state.message).toContain(text)
})

test('denied OPFS keeps its text and says how to enable storage', async () => {
  const { session, options } = await openThrough([
    () =>
      new VfsError(
        'STORAGE_UNAVAILABLE',
        'waffle-vfs-opfs',
        'OPFS storage is unavailable: OPFS blocked',
      ),
  ])
  expect(options).toHaveLength(1)
  expect(session.state).toMatchObject({ phase: Phase.Failed, code: 'STORAGE_UNAVAILABLE' })
  expect(session.state.message).toContain('OPFS blocked')
  expect(session.state.message).toContain('OPFS storage enabled')
  expect(session.state.remedy).toBeUndefined()
})

test('only a refused workspace lock offers takeover', async () => {
  const { session, fs, options } = fixture()
  fs.ready = async () => {
    throw busy
  }
  await session.open()
  expect(options).toHaveLength(1)
  expect(session.state.phase).toBe(Phase.Busy)
  expect(session.state.code).toBeUndefined()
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
