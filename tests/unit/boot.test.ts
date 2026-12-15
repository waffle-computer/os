import { test, expect } from 'bun:test'
import { imagePath, STAMP } from '../../src/session/catalog'
import { encode, rooted } from '../../src/session/disk'
import { readManifest } from '../../src/session/inventory'
import { Phase, Refusal } from '../../src/session/state'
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

test('one owner and one teardown, with defaults from the runtime', async () => {
  const { session, events, options } = fixture()
  const boot = session.open()
  expect(session.state.phase).toBe(Phase.Booting)
  expect(session.open()).toBe(boot)
  await boot
  expect(session.state.phase).toBe(Phase.Ready)
  expect(session.state.defaults).toEqual({
    cwd: '/home/user',
    env: {
      HOME: '/home/user',
      TERM: 'xterm-256color',
      TERMCAP: 'xterm-256color|xterm:co#80:li#24:am:ce=\\E[K:up=\\E[A:le=^H:cl=\\E[H\\E[2J:',
      SHELL: '/bin/dash',
      PATH: '/usr/bin:/bin',
      XDG_RUNTIME_DIR: '/run/user/1000',
      WAYLAND_DISPLAY: 'wayland-0',
    },
  })
  expect('PS1' in (session.state.defaults?.env ?? {})).toBe(false)
  expect(options[0]?.filesystem).toMatchObject({
    storage: 'opfs',
    name: 'waffle-os',
    onBusy: 'error',
  })
  expect(options[0]?.workspaceOwnership?.reloadGraceMs).toBe(1200)
  expect(events).toEqual(['ready', 'mkdir /home/user'])
  expect(options[0]?.preparedReceipts).toEqual([])
  const close = session.close()
  expect(session.close()).toBe(close)
  await close
  await session.close()
  expect(events.slice(-2)).toEqual(['flush', 'dispose'])
  expect(session.state.phase).toBe(Phase.Closed)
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
