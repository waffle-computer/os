import { expect, test } from 'bun:test'
import { HOME_PATH, Kind } from '../../../src/session/home/files'
import { decode, rooted } from '../../../src/session/disk'
import { HOME } from '../../../src/session/storage'
import { Phase } from '../../../src/session/state'
import { fixture, joining } from '../fixture'

function failureName(error: unknown) {
  return error instanceof Error ? error.name : undefined
}

test('opening a view borrows the running guest home and detaching releases only that root', async () => {
  const { session, disk } = fixture()
  const view = new AbortController()
  await expect(session.openDesktopFiles(view.signal)).rejects.toThrow('Session unavailable')
  await session.open()
  try {
    const files = await session.openDesktopFiles(view.signal)
    await files.create(HOME_PATH, 'shared.txt', Kind.File, 'read this from the shell')
    await rooted(await disk, async (root) => {
      const file = await root.readFile('home/user/shared.txt')
      expect(decode(file.bytes)).toBe('read this from the shell')
      await root.rename('home/user/shared.txt', 'home/user/from-shell.txt')
    })
    expect(await files.read('~/from-shell.txt')).toBe('read this from the shell')
    await expect(files.read('~/../../etc/passwd')).rejects.toThrow()
    view.abort()
    expect(await files.create(HOME_PATH, 'retired', Kind.File).catch(failureName)).toBe(
      'AbortError',
    )
    await files.dispose()
    expect(session.state.phase).toBe(Phase.Ready)
    const next = await session.openDesktopFiles(new AbortController().signal)
    expect(await next.read('~/from-shell.txt')).toBe('read this from the shell')
    await session.close()
    expect(await next.list(HOME_PATH).catch(failureName)).toBe('AbortError')
  } finally {
    await session.close()
  }
})

test('a follower cannot open Home through the page it follows', async () => {
  const app = fixture()
  const { opened, presence } = await joining(app)
  presence.follow()
  await opened
  try {
    expect(app.session.state.phase).toBe(Phase.Following)
    await expect(app.session.openDesktopFiles(new AbortController().signal)).rejects.toThrow(
      'Session unavailable',
    )
    expect(app.options).toHaveLength(0)
  } finally {
    await app.session.close()
  }
})

test('reset revokes the old port before replacing Home and exposes a fresh root', async () => {
  const { session } = fixture()
  const { signal } = new AbortController()
  await session.open()
  try {
    const files = await session.openDesktopFiles(signal)
    await files.create(HOME_PATH, 'before', Kind.File)
    const reset = session.resetHome()
    expect(await files.create(HOME_PATH, 'during', Kind.File).catch(failureName)).toBe('AbortError')
    await reset
    expect(await files.create(HOME_PATH, 'after', Kind.File).catch(failureName)).toBe('AbortError')
    const fresh = await session.openDesktopFiles(signal)
    expect(await fresh.list(HOME_PATH)).toEqual([])
    await fresh.dispose()
  } finally {
    await session.close()
  }
})

test('a late root closes once and before the final save even when its view has gone', async () => {
  const { session, fs, events } = fixture()
  await session.open()
  const original = fs.root
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  fs.root = async (path, options) => {
    const root = await original(path, options)
    if (path !== HOME) return root
    const close = root.close.bind(root)
    root.close = async () => {
      await close()
      events.push('desktop root closed')
    }
    started.resolve()
    await release.promise
    return root
  }
  const view = new AbortController()
  const opening = session.openDesktopFiles(view.signal)
  await started.promise
  view.abort()
  const closing = session.close()
  release.resolve()
  expect(await opening.catch(failureName)).toBe('AbortError')
  await closing
  expect(events.filter((event) => event === 'desktop root closed')).toHaveLength(1)
  expect(events.indexOf('desktop root closed')).toBeLessThan(events.lastIndexOf('flush'))
})

test('powering down joins a write already accepted by Files before the final save', async () => {
  const { session, fs, events } = fixture()
  await session.open()
  const original = fs.root
  const writing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<void>()
  session.onStopping = async () => stopped.resolve()
  fs.root = async (path, options) => {
    const root = await original(path, options)
    if (path !== HOME) return root
    const mkdir = root.mkdir.bind(root)
    root.mkdir = async (name, mode) => {
      writing.resolve()
      await release.promise
      await mkdir(name, mode)
      events.push('folder created')
    }
    return root
  }
  const files = await session.openDesktopFiles(new AbortController().signal)
  const created = files.create(HOME_PATH, 'folder', Kind.Directory)
  await writing.promise
  const closing = session.close()
  await stopped.promise
  release.resolve()
  await created
  await closing
  expect(events.indexOf('folder created')).toBeGreaterThanOrEqual(0)
  expect(events.indexOf('folder created')).toBeLessThan(events.lastIndexOf('flush'))
})
