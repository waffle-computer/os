import { expect, spyOn, test } from 'bun:test'
import { OwnerLossReason, PowerAction, type RootedFilesystem } from '@waffle-os/runtime'
import { FilesModel } from '../../../src/desktop/files/model'
import { Mode } from '../../../src/session/catalog'
import { HOME_PATH, Kind } from '../../../src/session/home/files'
import { encode, rooted, stat, write } from '../../../src/session/disk'
import { HOME } from '../../../src/session/storage'
import { Phase } from '../../../src/session/state'
import { fixture, joining } from '../fixture'

function failureName(error: unknown) {
  return error instanceof Error ? error.name : undefined
}

async function seed(disk: ReturnType<typeof fixture>['disk']) {
  const { signal } = new AbortController()
  await rooted(await disk, (root) =>
    write(root, 'home/user/shared.txt', encode('from the shell'), Mode.Data, signal),
  )
}

test('opening a view borrows the running guest home and detaching releases only that root', async () => {
  const { session, disk } = fixture()
  const view = new AbortController()
  await expect(session.openDesktopFiles(view.signal)).rejects.toThrow('Session unavailable')
  await session.open()
  try {
    const files = await session.openDesktopFiles(view.signal)
    await seed(disk)
    expect(await files.read('~/shared.txt')).toBe('from the shell')
    await rooted(await disk, (root) =>
      root.rename('home/user/shared.txt', 'home/user/from-shell.txt'),
    )
    expect(await files.read('~/from-shell.txt')).toBe('from the shell')
    await expect(files.read('~/../../etc/passwd')).rejects.toThrow()
    const [entry] = await files.list(HOME_PATH)
    view.abort()
    expect(await files.removeFile(entry!).catch(failureName)).toBe('AbortError')
    await files.dispose()
    expect(session.state.phase).toBe(Phase.Ready)
    const next = await session.openDesktopFiles(new AbortController().signal)
    expect(await next.read('~/from-shell.txt')).toBe('from the shell')
    await session.close()
    expect(await next.list(HOME_PATH).catch(failureName)).toBe('AbortError')
  } finally {
    await session.close()
  }
})

test('a live Home lends only version-checked file deletion to the desktop', async () => {
  const { session, disk } = fixture()
  await session.open()
  try {
    await seed(disk)
    await rooted(await disk, (root) => root.mkdir('home/user/Projects'))
    const files = await session.openDesktopFiles(new AbortController().signal)
    expect(files.create).toBeUndefined()
    expect(files.rename).toBeUndefined()
    expect(files.removeFolder).toBeUndefined()
    const model = await FilesModel.create(files)
    const [folder, file] = model.state.entries
    expect(model.canCreate).toBe(false)
    expect(model.canRename).toBe(false)
    expect(model.canRemove(folder!)).toBe(false)
    expect(model.canRemove(file!)).toBe(true)
    expect(await model.create('new', Kind.File)).toBe(false)
    expect(await model.create('new', Kind.Directory)).toBe(false)
    expect(await model.rename(file!, 'renamed')).toBe(false)
    expect(await model.remove(folder!)).toBe(false)
    await expect(files.removeFile(folder!)).rejects.toThrow()
    await model.open(file!.path)
    expect(model.state.preview?.text).toBe('from the shell')
    expect(await model.remove(model.state.preview!.entry)).toBe(true)
    expect(model.state.entries).toEqual([folder!])
    expect(await rooted(await disk, (root) => stat(root, 'home/user/shared.txt'))).toBeUndefined()
    await model.dispose()
  } finally {
    await session.close()
  }
})

test('a file replaced after the final stat survives confirmation', async () => {
  const { session, fs, disk } = fixture()
  await session.open()
  try {
    await seed(disk)
    const original = fs.root
    fs.root = async (path, options) => {
      const root = await original(path, options)
      if (path === HOME) replaceBeforeUnlink(root)
      return root
    }
    const files = await session.openDesktopFiles(new AbortController().signal)
    const model = await FilesModel.create(files)
    expect(await model.remove(model.state.entries[0]!)).toBe(false)
    expect(model.state.error).toContain('changed')
    expect(await files.read('~/shared.txt')).toBe('replacement')
    expect(await files.read('~/previous')).toBe('from the shell')
    await model.dispose()
  } finally {
    await session.close()
  }
})

function replaceBeforeUnlink(root: RootedFilesystem) {
  const unlink = root.unlink.bind(root)
  root.unlink = async (path, options) => {
    await root.rename(path, 'previous')
    await write(root, 'shared.txt', encode('replacement'), Mode.Data, new AbortController().signal)
    return unlink(path, options)
  }
}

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

test('a ready boot opens no root for a detached view, lost disk or retired page claim', async () => {
  const { session, first, fs } = fixture()
  await session.open()
  try {
    using roots = spyOn(fs, 'root')
    const { signal } = new AbortController()
    expect(await session.openDesktopFiles(AbortSignal.abort()).catch(failureName)).toBe(
      'AbortError',
    )
    fs.ownershipLost = true
    await expect(session.openDesktopFiles(signal)).rejects.toThrow('Session unavailable')
    fs.ownershipLost = false
    first.unavailable(new Error('Runtime is retiring'))
    expect(session.state.phase).toBe(Phase.Ready)
    await expect(session.openDesktopFiles(signal)).rejects.toThrow('Session unavailable')
    expect(roots).not.toHaveBeenCalled()
  } finally {
    await session.close()
  }
})

test('a power request stops new Files views before the guest exits', async () => {
  const { session } = fixture()
  await session.open()
  const poweringDown = session.requestPowerAction(PowerAction.PowerOff)
  try {
    expect(session.state.phase).toBe(Phase.Ready)
    await expect(session.openDesktopFiles(new AbortController().signal)).rejects.toThrow(
      'Session unavailable',
    )
  } finally {
    await poweringDown
    await session.close()
  }
})

test('losing leadership revokes writes and discards a preview still in flight', async () => {
  const { session, disk, fs } = fixture()
  await session.open()
  await seed(disk)
  const original = fs.root
  const reading = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  fs.root = async (path, options) => {
    const root = await original(path, options)
    if (path !== HOME) return root
    const read = root.readFile.bind(root)
    root.readFile = async (name, request) => {
      const result = await read(name, request)
      reading.resolve()
      await release.promise
      return result
    }
    return root
  }
  try {
    const files = await session.openDesktopFiles(new AbortController().signal)
    const [entry] = await files.list(HOME_PATH)
    const preview = files.read(entry!.path).catch(failureName)
    await reading.promise
    fs.ownershipLost = true
    fs.onOwnershipLost!({ reason: OwnerLossReason.Superseded, message: 'Another tab took over' })
    release.resolve()
    expect(await files.removeFile(entry!).catch(failureName)).toBe('AbortError')
    expect(await preview).toBe('AbortError')
  } finally {
    release.resolve()
    await session.close()
  }
})

test('reset revokes the old port before replacing Home and exposes a fresh root', async () => {
  const { session, disk } = fixture()
  const { signal } = new AbortController()
  await session.open()
  try {
    const files = await session.openDesktopFiles(signal)
    await seed(disk)
    const [entry] = await files.list(HOME_PATH)
    const reset = session.resetHome()
    expect(await files.removeFile(entry!).catch(failureName)).toBe('AbortError')
    await reset
    expect(await files.removeFile(entry!).catch(failureName)).toBe('AbortError')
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

test('a detached root that failed to close is reported only on its own boot', async () => {
  const { session, fs } = fixture()
  await session.open()
  const original = fs.root
  const failure = new Error('Could not close the Home root')
  fs.root = async (path, options) => {
    const root = await original(path, options)
    if (path !== HOME) return root
    fs.root = original
    const close = root.close.bind(root)
    root.close = async () => {
      await close()
      throw failure
    }
    return root
  }
  try {
    const view = new AbortController()
    const files = await session.openDesktopFiles(view.signal)
    view.abort()
    expect(await files.dispose().catch((error: unknown) => error)).toBe(failure)
    await session.close()
    expect(session.state.message).toContain(failure.message)
    expect(session.state.synced).toBe(false)
    await session.open()
    await session.openDesktopFiles(new AbortController().signal)
    await session.close()
    expect(session.state.synced).toBe(true)
    expect(session.state.message).toBeUndefined()
  } finally {
    await session.close()
  }
})

test('powering down joins an admitted deletion before the final save', async () => {
  const { session, fs, disk, events } = fixture()
  await session.open()
  await seed(disk)
  const original = fs.root
  const writing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<void>()
  session.onStopping = async () => stopped.resolve()
  fs.root = async (path, options) => {
    const root = await original(path, options)
    if (path !== HOME) return root
    const unlink = root.unlink.bind(root)
    root.unlink = async (name, condition) => {
      writing.resolve()
      await release.promise
      const removed = await unlink(name, condition)
      events.push('file removed')
      return removed
    }
    return root
  }
  const files = await session.openDesktopFiles(new AbortController().signal)
  const [entry] = await files.list(HOME_PATH)
  const removed = files.removeFile(entry!)
  await writing.promise
  const closing = session.close()
  await stopped.promise
  release.resolve()
  await removed
  await closing
  expect(events.indexOf('file removed')).toBeGreaterThanOrEqual(0)
  expect(events.indexOf('file removed')).toBeLessThan(events.lastIndexOf('flush'))
})
