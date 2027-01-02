import { afterEach, expect, test } from 'bun:test'
import {
  createRuntime,
  Errno,
  runtimeAvailability,
  type FilesystemWatchOptions,
  type RuntimeFilesystem,
} from '@waffle-os/runtime'
import { createTestFilesystem } from '@waffle-os/runtime/testing/filesystem'
import { Attempt } from '../../../src/session/attempt'
import { errno, stat } from '../../../src/session/disk'
import { type DesktopFiles, desktopFiles, Kind } from '../../../src/session/home/files'
import { DesktopRoots } from '../../../src/session/home/open'
import { Sort, View } from '../../../src/desktop/files/list'
import { type FilesState, FilesModel } from '../../../src/desktop/files/model'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  cleanup.reverse()
  for (const release of cleanup) await release()
  cleanup.length = 0
})

async function fixture(
  decorate: (port: DesktopFiles) => DesktopFiles = (port) => port,
  watch?: RuntimeFilesystem['watch'],
) {
  const disk = await createTestFilesystem()
  cleanup.push(disk.dispose)
  const root = await disk.root('/')
  cleanup.push(() => root.close())
  await root.mkdir('home/user/Projects/src', { recursive: true })
  await root.mkdir('other')
  const port = await desktopFiles({ root: disk.root, watch }, '/home/user')
  const model = await FilesModel.create(decorate(port))
  cleanup.push(() => model.dispose())
  return { root, model, disk, port }
}

// The test disk supplies only rooted operations. Watch the real runtime's Home.
async function liveFixture(start?: string) {
  const boot = new Attempt()
  const platform = { createRuntime, runtimeAvailability }
  cleanup.push(() => boot.dispose())
  const runtime = boot.create(platform, { filesystem: { storage: 'memory' } })
  const fs = runtime.filesystem
  await fs.ready()
  await fs.mkdirp('/home/user/Projects/src')
  const root = await fs.root('/')
  cleanup.push(() => root.close())
  const roots = new DesktopRoots()
  cleanup.push(() => roots.drain())
  const port = await roots.open(boot, platform, boot.signal, new AbortController().signal)
  const model = await FilesModel.create(port, start)
  cleanup.push(() => model.dispose())
  return { model, root, fs }
}

function until(model: FilesModel, done: (state: FilesState) => boolean) {
  if (done(model.state)) return Promise.resolve()
  const { promise, resolve } = Promise.withResolvers<void>()
  const stop = model.subscribe((state) => {
    if (!done(state)) return
    stop()
    resolve()
  })
  return promise
}

test('new folders and files, preview, rename and confirmed removal share one home tree', async () => {
  const { model, root } = await fixture()
  expect(model.canCreate).toBe(true)
  expect(model.canRename).toBe(true)
  expect(model.canRemove(model.state.entries[0]!)).toBe(true)
  await model.open('~/Projects')
  await model.create('Docs', Kind.Directory)
  await model.open('~/Projects/Docs')
  const text = '<script>alert("hi")</script>\n🍓'
  await model.create('notes.md', Kind.File, text)
  const [notes] = model.state.entries
  expect(notes?.name).toBe('notes.md')
  await model.rename(notes!, 'todo.md')
  const item = (await model.search()).find((entry) => entry.name === 'todo.md')!
  expect(item.path).toBe('~/Projects/Docs/todo.md')
  await model.open('~')
  await model.open(item.path)
  expect(model.state.path).toBe('~/Projects/Docs')
  expect(model.state.preview?.text).toBe(text)
  await model.remove(item)
  expect(model.state.preview).toBeUndefined()
  expect(model.state.entries).toEqual([])
  expect((await model.search()).some((entry) => entry.name === 'todo.md')).toBe(false)
  await model.back()
  expect(model.state.path).toBe('~')
  await model.forward()
  expect(model.state.path).toBe('~/Projects/Docs')
  await model.open('~/Projects')
  await model.remove(model.state.entries[0]!)
  expect(model.state.entries.map((item) => item.name)).toEqual(['src'])
  expect(await root.stat('home/user/Projects/src')).toMatchObject({ kind: Kind.Directory })
})

test('refuses traversal, malformed names, links, root mutation and replacement', async () => {
  const { model, root, disk, port } = await fixture()
  await root.symlink('/other', 'home/user/link')
  await root.symlink('/other', 'alias')
  expect(await desktopFiles(disk, '/alias').catch(errno)).toBe(Errno.ELOOP)
  for (const path of ['/other', '~/', '~/../other', '~/Projects//src', '~/link', '~/.']) {
    await model.open(path)
    expect(model.state.path).toBe('~')
    expect(model.state.error).toBeTruthy()
  }
  for (const name of ['', '..', ' ', '/', '.', 'a/b', 'a\\b', '\0', '\ud800']) {
    expect(await model.create(name, Kind.File)).toBe(false)
  }
  expect(await port.create('~/link', 'escaped', Kind.File).catch(errno)).toBe(Errno.ELOOP)
  expect((await model.search()).map((item) => item.path)).toEqual(['~/Projects', '~/Projects/src'])
  const projects = model.state.entries[0]!
  expect(await model.remove({ ...projects, path: '~' })).toBe(false)
  expect(await model.rename(projects, '../other')).toBe(false)
  await model.create('one', Kind.File, 'original')
  expect(await model.create('one', Kind.File, 'replacement')).toBe(false)
  expect(await model.rename(projects, 'one')).toBe(false)
  expect(await port.read('~/one')).toBe('original')
  expect(await stat(root, 'other/escaped')).toBeUndefined()
})

test('filters and sorts the current directory while keeping folders first', async () => {
  const { model } = await fixture()
  for (const name of ['z.css', 'f10.ts', 'f2.ts']) await model.create(name, Kind.File)
  const names = () => model.state.entries.map((entry) => entry.name)
  expect(names()).toEqual(['Projects', 'f2.ts', 'f10.ts', 'z.css'])
  model.setView(View.List)
  model.setSort(Sort.Reverse)
  expect(names()).toEqual(['Projects', 'z.css', 'f10.ts', 'f2.ts'])
  model.setSort(Sort.Type)
  expect(names()).toEqual(['Projects', 'z.css', 'f2.ts', 'f10.ts'])
  model.setFilter('F')
  expect(names()).toEqual(['f2.ts', 'f10.ts'])
  await model.open('~/Projects')
  expect(model.state).toMatchObject({ view: View.List, filter: '', sort: Sort.Type })
  await model.back()
  await model.open('~/Projects/src')
  expect(model.state.canForward).toBe(false)
})

test('watches changes by other clients and invalidates command results', async () => {
  const { model, root, fs } = await liveFixture()
  expect(await model.search()).toHaveLength(2)
  const added = until(model, (state) => state.entries.some((entry) => entry.name === 'Inbox'))
  await root.mkdir('home/user/Inbox')
  await added
  expect((await model.search()).some((entry) => entry.name === 'Inbox')).toBe(true)
  await fs.writeFile('/home/user/Projects/note', 'one', { exclusive: true })
  await model.open('~/Projects/note')
  expect(model.state.preview?.text).toBe('one')
  const updated = until(model, (state) => state.preview?.text === 'two')
  const file = await root.open('home/user/Projects/note', { access: 'write' })
  await file.write(new TextEncoder().encode('two'))
  await file.close()
  await updated
  const removed = until(
    model,
    (state) => !state.preview && !state.entries.some((entry) => entry.name === 'note'),
  )
  await root.unlink('home/user/Projects/note')
  await removed
  await model.dispose()
  expect(model.state.watchWarning).toBeUndefined()
})

test('one open search follows guest writes, renames and deletions outside the current folder', async () => {
  const { model, root, fs } = await liveFixture()
  const added = Promise.withResolvers<void>()
  const renamed = Promise.withResolvers<void>()
  const removed = Promise.withResolvers<void>()
  let sawRename = false
  const stop = model.followSearch((entries) => {
    const paths = entries?.map((entry) => entry.path)
    if (!paths) throw new Error('Home search failed')
    if (paths.includes('~/Projects/src/note')) return added.resolve()
    if (paths.includes('~/Projects/src/todo')) {
      sawRename = true
      return renamed.resolve()
    }
    if (sawRename) removed.resolve()
  })
  await model.search()
  await fs.writeFile('/home/user/Projects/src/note', 'one', { exclusive: true })
  await added.promise
  await root.rename('home/user/Projects/src/note', 'home/user/Projects/src/todo')
  await renamed.promise
  await root.unlink('home/user/Projects/src/todo')
  await removed.promise
  expect(model.state.path).toBe('~')
  stop()
})

test('a watch that fails before the first listing keeps its guidance through navigation and edits', async () => {
  const { model } = await fixture(undefined, () => {
    throw new Error('Could not start watch')
  })
  expect(model.state.entries[0]?.name).toBe('Projects')
  expect(model.state.watchWarning).toContain('Refresh')
  expect(model.state.error).toBeUndefined()
  await model.open('~/Projects')
  await model.back()
  await model.forward()
  expect(model.state.path).toBe('~/Projects')
  expect(model.state.watchWarning).toContain('Refresh')
  expect(await model.create('src', Kind.Directory)).toBe(false)
  expect(model.state.error).toContain('already in use')
  model.clearError()
  expect(model.state.error).toBeUndefined()
  expect(await model.create('readme', Kind.File)).toBe(true)
  expect(model.state.watchWarning).toContain('Refresh')
})

test('reopening Files without a watch refreshes the preview and keeps manual refresh visible', async () => {
  const { model, root, port } = await fixture()
  await port.create('~', 'note', Kind.File, 'one')
  await model.open('~/note')
  expect(model.state.preview?.text).toBe('one')
  await port.create('~', 'replacement', Kind.File, 'two')
  await root.rename('home/user/replacement', 'home/user/note')
  await model.open('~/missing')
  expect(model.state.error).toBeTruthy()
  // The desktop reloads the same model before mounting the new Files view.
  model.reload()
  const warnings: (string | undefined)[] = []
  const stop = model.subscribe((state) => warnings.push(state.watchWarning))
  await until(model, (state) => state.preview?.text === 'two')
  stop()
  expect(warnings.every((warning) => warning?.includes('Refresh'))).toBe(true)
  expect(model.state.error).toBeUndefined()
})

test('an overflow rereads Home and a stopped watch leaves search and refresh usable', async () => {
  const closed = Promise.withResolvers<void>()
  let watcher: FilesystemWatchOptions | undefined
  const { model, root } = await fixture(undefined, (path, options) => {
    expect(path).toBe('/home/user')
    expect(options?.recursive).toBe(true)
    watcher = options
    return { close: closed.resolve, closed: closed.promise }
  })
  expect(await model.search()).toHaveLength(2)
  await root.mkdir('home/user/Inbox')
  const inbox = until(model, (state) => state.places.includes('~/Inbox'))
  watcher!.onBatch!({ kind: 'overflow', events: [] })
  await inbox
  expect(await model.search()).toHaveLength(3)
  expect(model.state.watchWarning).toBeUndefined()
  await model.open('~/missing')
  const error = model.state.error
  expect(error).toContain('no longer exists')
  const stopped = until(model, (state) => Boolean(state.watchWarning))
  watcher!.onError!(new Error('watch stopped'))
  closed.resolve()
  await stopped
  expect(model.state.error).toBe(error)
  expect(model.state.watchWarning).toContain('Refresh')
  await root.mkdir('home/user/Incoming')
  expect(await model.search()).toHaveLength(4)
  model.setFilter('inc')
  const shown = until(model, (state) => state.entries[0]?.name === 'Incoming')
  model.reload()
  await shown
  expect(model.state.filter).toBe('inc')
  expect(model.state.error).toBeUndefined()
  expect(model.state.watchWarning).toContain('Refresh')
})

test('retiring a port closes its watch and ignores late notifications', async () => {
  const closed = Promise.withResolvers<void>()
  let watcher: FilesystemWatchOptions | undefined
  let closes = 0
  let notifications = 0
  const watch: RuntimeFilesystem['watch'] = (_, options) => {
    watcher = options
    return {
      closed: closed.promise,
      close() {
        closes++
        closed.resolve()
      },
    }
  }
  const { model, port } = await fixture((port) => ({ ...port, watch: undefined }), watch)
  const watching = port.watch!(() => notifications++)
  await model.dispose()
  await watching
  watcher!.onBatch!({ kind: 'overflow', events: [] })
  expect(closes).toBe(1)
  expect(notifications).toBe(0)
  await expect(port.watch!(() => {})).rejects.toThrow()
})

test('older preview reads cannot overwrite later navigation or publish stale errors', async () => {
  const started = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<string>()
  const { model, port } = await fixture((port) => ({
    ...port,
    read: () => {
      started.resolve()
      return pending.promise
    },
  }))
  await port.create('~', 'slow', Kind.File)
  const opening = model.open('~/slow')
  await started.promise
  await model.open('~/Projects')
  pending.reject(new Error('old request'))
  await opening
  expect(model.state.path).toBe('~/Projects')
  expect(model.state.error).toBeUndefined()
  expect(model.state.preview).toBeUndefined()
})

test('rejects stale deletion and removes a confirmed folder without following links', async () => {
  const { root, model } = await fixture()
  const old = model.state.entries[0]!
  await root.rename('home/user/Projects', 'home/user/Old')
  await root.mkdir('home/user/Projects')
  expect(await model.remove(old)).toBe(false)
  expect(await root.stat('home/user/Projects')).toMatchObject({ kind: Kind.Directory })
  await root.symlink('/other', 'home/user/Old/link')
  const folder = (await model.search()).find((entry) => entry.name === 'Old')!
  expect(await model.remove(folder)).toBe(true)
  expect(await stat(root, 'home/user/Old')).toBeUndefined()
  expect(await root.stat('other')).toMatchObject({ kind: Kind.Directory })
})

test('a removed folder drops out of Places and navigation falls back to Home', async () => {
  const { root, model } = await liveFixture('~/Projects/src')
  expect(model.state.places).toContain('~/Projects/src')
  const home = until(model, (state) => state.path === '~')
  await root.rmdir('home/user/Projects/src')
  await home
  expect(model.state.places).not.toContain('~/Projects/src')
  expect(model.state.canBack).toBe(false)
  expect(model.state.error).toBeTruthy()
})

test('distinguishes a binary file from empty text', async () => {
  const { model } = await fixture()
  await model.create('empty', Kind.File)
  await model.open('~/empty')
  expect(model.state.preview?.text).toBe('')
  await model.create('binary', Kind.File, '\0')
  await model.open('~/binary')
  expect(model.state.preview).toBeUndefined()
  expect(model.state.error).toContain('UTF-8')
})

test('Back skips a folder removed under the current view', async () => {
  const { root, model } = await liveFixture()
  await model.open('~/Projects')
  await model.open('~/Projects/src')
  const home = until(model, (state) => state.path === '~')
  await root.rmdir('home/user/Projects/src')
  await home
  await model.back()
  expect(model.state.path).toBe('~/Projects')
})

test('Back and Forward skip removed folders without opening replacements or losing valid visits', async () => {
  const { root, model } = await fixture()
  await root.mkdir('home/user/Docs')
  await model.open('~/Projects')
  await model.open('~/Projects/src')
  await model.open('~/Docs')
  await root.rmdir('home/user/Projects/src')
  await model.back()
  expect(model.state).toMatchObject({ path: '~/Projects', canForward: true, error: undefined })
  await model.back()
  await root.rmdir('home/user/Projects')
  await model.create('Projects', Kind.File, 'replacement')
  await model.forward()
  expect(model.state).toMatchObject({ path: '~/Docs', canForward: false, preview: undefined })
  await model.back()
  await root.rmdir('home/user/Docs')
  await model.forward()
  expect(model.state).toMatchObject({ path: '~', canBack: false, canForward: false })
})

test('a transient listing failure keeps the current folder and the history entry for retry', async () => {
  let failing = false
  const attempts: string[] = []
  const { model } = await fixture((port) => ({
    ...port,
    async list(path) {
      if (failing) attempts.push(path)
      if (failing && path === '~/Projects')
        throw Object.assign(new Error('Temporary read failure'), { errno: Errno.EIO })
      return port.list(path)
    },
  }))
  await model.open('~/Projects')
  await model.open('~/Projects/src')
  failing = true
  await model.back()
  expect(model.state).toMatchObject({
    path: '~/Projects/src',
    canBack: true,
    error: 'Temporary read failure',
  })
  failing = false
  await model.back()
  expect(model.state).toMatchObject({ path: '~/Projects', error: undefined })
  failing = true
  model.reload()
  await until(model, (state) => Boolean(state.error))
  expect(model.state).toMatchObject({ path: '~/Projects', canForward: true })
  expect(attempts).toEqual(['~/Projects', '~/Projects'])
  failing = false
  await model.forward()
  expect(model.state.path).toBe('~/Projects/src')
})

test('idle Home notifications invalidate the view while search and returning views refresh independently', async () => {
  const closed = Promise.withResolvers<void>()
  let watcher!: FilesystemWatchOptions
  let reads = 0
  let listings = 0
  let kinds = 0
  const { model, port, root } = await fixture(
    (port) => ({
      ...port,
      kind(path) {
        kinds++
        return port.kind(path)
      },
      list(path) {
        listings++
        return port.list(path)
      },
      read(path) {
        reads++
        return port.read(path)
      },
    }),
    (_, options) => {
      watcher = options!
      return { close: closed.resolve, closed: closed.promise }
    },
  )
  const changed = () => watcher.onBatch!({ kind: 'overflow', events: [] })
  const stop = model.subscribe(() => {})
  await port.create('~', 'note', Kind.File, 'x'.repeat(1024 * 1024))
  await model.open('~/note')
  // Close while a notification is resolving the file, before it starts the preview read.
  changed()
  stop()
  expect(reads).toBe(1)
  const before = { reads, listings, kinds }
  await port.create('~', 'replacement', Kind.File, 'updated')
  await root.rename('home/user/replacement', 'home/user/note')
  changed()
  changed()
  changed()
  expect({ reads, listings, kinds }).toEqual(before)
  const found = Promise.withResolvers<void>()
  const stopSearch = model.followSearch((entries) => {
    if (entries?.some((entry) => entry.name === 'guest')) found.resolve()
  })
  await model.search()
  await root.mkdir('home/user/Projects/src/guest')
  changed()
  await found.promise
  stopSearch()
  expect(reads).toBe(1)
  expect(kinds).toBe(before.kinds)
  const searched = listings
  const updated = Promise.withResolvers<void>()
  const first = model.subscribe((state) => {
    if (state.preview?.text === 'updated') updated.resolve()
  })
  await updated.promise
  const second = model.subscribe(() => {})
  expect(kinds).toBe(before.kinds + 1)
  expect(reads).toBe(2)
  expect(listings).toBe(searched + 1)
  first()
  second()
})

test('a manual reload reads the folder even without a watch or a mounted view', async () => {
  const requested = Promise.withResolvers<void>()
  let reloading = false
  const { model, root } = await fixture((port) => ({
    ...port,
    list(path) {
      if (reloading) requested.resolve()
      return port.list(path)
    },
  }))
  await root.mkdir('home/user/Guest')
  reloading = true
  model.reload()
  await requested.promise
  await until(model, (state) => state.places.includes('~/Guest'))
  expect(model.state.watchWarning).toContain('Refresh')
})

test('Back and Forward skip visited directories replaced by rejected symbolic links', async () => {
  const { root, model, port } = await fixture()
  await root.mkdir('home/user/Docs')
  await root.mkdir('home/user/Downloads')
  await model.open('~/Projects')
  await model.open('~/Docs')
  await model.open('~/Downloads')
  await root.rename('home/user/Docs', 'home/user/Old')
  await root.symlink('/other', 'home/user/Docs')
  expect(await port.list('~/Docs').catch(errno)).toBe(Errno.ELOOP)
  await model.back()
  expect(model.state).toMatchObject({ path: '~/Projects', canForward: true, error: undefined })
  await model.back()
  await root.rename('home/user/Projects', 'home/user/Archive')
  await root.symlink('Archive', 'home/user/Projects')
  expect(await port.list('~/Projects').catch(errno)).toBe(Errno.ELOOP)
  await model.forward()
  expect(model.state).toMatchObject({ path: '~/Downloads', canForward: false, error: undefined })
})

test('a failed Forward during a Home refresh still updates the listing and Places', async () => {
  const closed = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let watcher!: FilesystemWatchOptions
  let pause = false
  const { model, root } = await fixture(
    (port) => ({
      ...port,
      async list(path) {
        const entries = await port.list(path)
        if (!pause || path !== '~') return entries
        pause = false
        started.resolve()
        await release.promise
        return entries
      },
    }),
    (_, options) => {
      watcher = options!
      return { close: closed.resolve, closed: closed.promise }
    },
  )
  await model.open('~/Projects')
  await model.back()
  expect(model.state.places).toContain('~/Projects')
  expect(model.state.entries[0]?.path).toBe('~/Projects')
  const refreshed = until(
    model,
    (state) => !state.entries.length && !state.places.includes('~/Projects'),
  )
  await root.rename('home/user/Projects', 'other/Projects')
  pause = true
  watcher.onBatch!({ kind: 'overflow', events: [] })
  await started.promise
  try {
    await model.forward()
  } finally {
    release.resolve()
  }
  await refreshed
  expect(model.state).toMatchObject({ path: '~', canForward: false, entries: [], places: ['~'] })
})

test('one insertion among 129 entries changes only the new row, even across a selective filter', async () => {
  const { model, root } = await fixture()
  for (let i = 0; i < 128; i++) await root.mkdir('home/user/dir-' + i)
  await model.open('~')
  const original = new Set(model.state.entries)
  expect(original.size).toBe(129)
  const retained = () => model.state.entries.filter((entry) => original.has(entry)).length
  await root.mkdir('home/user/added')
  await model.open('~')
  expect(model.state.entries).toHaveLength(130)
  expect(retained()).toBe(129)
  const added = model.state.entries.find((entry) => entry.name === 'added')!
  model.setFilter('added')
  await root.mkdir('home/user/hidden')
  const refreshed = until(model, (state) => state.places.includes('~/hidden'))
  model.reload()
  await refreshed
  expect(model.state.entries).toHaveLength(1)
  expect(model.state.entries[0]).toBe(added)
  model.setFilter('')
  expect(model.state.entries).toHaveLength(131)
  expect(retained()).toBe(129)
  const unchanged = model.state.entries
  await model.open('~')
  expect(model.state.entries.every((entry, i) => entry === unchanged[i])).toBe(true)
})

test('a replacement at the same path cannot retarget a captured rename or removal', async () => {
  const { model, port, root } = await fixture()
  await model.create('notes', Kind.File, 'draft')
  const captured = model.state.entries.find((entry) => entry.name === 'notes')!
  const original = captured.ino
  await port.create('~', 'incoming', Kind.File, 'replacement')
  await root.rename('home/user/incoming', 'home/user/notes')
  await model.open('~')
  const replacement = model.state.entries.find((entry) => entry.path === captured.path)!
  expect(replacement.ino).not.toBe(original)
  expect(captured.ino).toBe(original)
  expect(await model.rename(captured, 'edited')).toBe(false)
  expect(await model.remove(captured)).toBe(false)
  expect(await port.read(replacement.path)).toBe('replacement')
  await model.open(replacement.path)
  expect(model.state.preview?.entry).toBe(replacement)
  expect(model.state.preview?.text).toBe('replacement')
})

test('entry reuse stops at a folder or model change even for the same inode', async () => {
  const { model, disk } = await fixture()
  const original = model.state.entries[0]!
  const other = await FilesModel.create(await desktopFiles(disk, '/home/user'))
  cleanup.push(() => other.dispose())
  expect(other.state.entries[0]).toEqual(original)
  expect(other.state.entries[0]).not.toBe(original)
  await model.open(original.path)
  await model.back()
  expect(model.state.entries[0]).toEqual(original)
  expect(model.state.entries[0]).not.toBe(original)
})
