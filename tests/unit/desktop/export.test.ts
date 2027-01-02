import { afterEach, expect, test } from 'bun:test'
import { Errno, type RevisionReader, type RootedFilesystem } from '@waffle-os/runtime'
import { createTestFilesystem } from '@waffle-os/runtime/testing/filesystem'
import { unpackTar } from 'modern-tar'
import { encode, errno, Kind, ROOT_OPTIONS } from '../../../src/session/disk'
import { exportEntry } from '../../../src/session/home/export'
import type { FileEntry } from '../../../src/session/home/files'
import type { WriteChunk } from '../../../src/session/home/transfer'

const MIB = 1024 * 1024
const FOLDER = 'Projects/docs'
const FILE = FOLDER + '/.data'
const discard: WriteChunk = async () => {}
const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  cleanup.reverse()
  for (const release of cleanup) await release()
  cleanup.length = 0
})

async function fixture(bytes = encode('original')) {
  const disk = await createTestFilesystem()
  cleanup.push(disk.dispose)
  const root = await disk.root('/', ROOT_OPTIONS)
  cleanup.push(() => root.close())
  await root.mkdir(FOLDER, { recursive: true })
  const replace = (path: string, data: Uint8Array) =>
    root.replaceFile(path, data, { durability: 'visible', operation: crypto.randomUUID() })
  await replace(FILE, bytes)
  const controller = new AbortController()
  async function select(path: string) {
    const { ino, kind } = await root.stat(path)
    if (kind !== Kind.File && kind !== Kind.Directory) throw new Error('Invalid fixture')
    const entry: FileEntry = { name: path.split('/').at(-1)!, path: '~/' + path, ino, kind }
    return (write = discard) => exportEntry(root, path, entry, write, controller.signal)
  }
  return { root, replace, controller, file: await select(FILE), folder: await select(FOLDER) }
}

function observe(
  root: RootedFilesystem,
  wrap: (reader: RevisionReader) => RevisionReader = (r) => r,
) {
  const open = root.openRevision
  const counts = { opened: 0, closed: 0, reads: 0 }
  root.openRevision = async (path) => {
    const reader = wrap(await open(path))
    counts.opened++
    return {
      ...reader,
      read(bytes, offset) {
        counts.reads++
        return reader.read(bytes, offset)
      },
      async close() {
        await reader.close()
        counts.closed++
      },
    }
  }
  return counts
}

test('streams binary data beyond preview size, awaiting each write before the next read', async () => {
  const source = new Uint8Array(2 * MIB + 7)
  for (let i = 0; i < source.length; i++) source[i] = i
  const { root, file } = await fixture(source)
  const counts = observe(root)
  const chunks: Uint8Array<ArrayBuffer>[] = []
  await file(async (bytes) => {
    chunks.push(bytes)
    expect(bytes.length).toBeLessThanOrEqual(MIB)
    await Promise.resolve()
    expect(counts.reads).toBe(chunks.length)
  })
  expect(await new Blob(chunks).bytes()).toEqual(source)
  expect(counts.closed).toBe(1)
})

test('checks the selected inode before opening a replacement', async () => {
  const { root, file, replace } = await fixture()
  const counts = observe(root)
  await replace(FILE, encode('different'))
  await expect(file()).rejects.toThrow(/changed/)
  expect(counts.opened).toBe(0)
})

test('rejects even a same-size revision of a different file with the original path intact', async () => {
  const { root, file, replace } = await fixture()
  await replace('other', encode('switched'))
  const open = root.openRevision
  root.openRevision = () => open('other')
  const counts = observe(root)
  await expect(file()).rejects.toThrow(/changed/)
  expect(counts).toEqual({ opened: 1, reads: 0, closed: 1 })
})

test('rejects a name replaced while opening even an empty revision', async () => {
  const { root, file, replace } = await fixture(new Uint8Array())
  const open = root.openRevision
  root.openRevision = async (path) => {
    const reader = await open(path)
    await replace(FILE, new Uint8Array())
    return reader
  }
  const counts = observe(root)
  await expect(file()).rejects.toThrow(/changed/)
  expect(counts).toEqual({ opened: 1, reads: 0, closed: 1 })
})

test('stops on an in-place edit between reads and closes the stale reader', async () => {
  const { root, file } = await fixture(new Uint8Array(2 * MIB))
  const counts = observe(root)
  const edit = async () => {
    const handle = await root.open(FILE, { access: 'write' })
    try {
      await handle.write(encode('edited'))
    } finally {
      await handle.close()
    }
  }
  expect(await file(edit).catch(errno)).toBe(Errno.ESTALE)
  expect(counts).toEqual({ opened: 1, reads: 2, closed: 1 })
})

test('rejects a short read without delivering partial data', async () => {
  const { root, file } = await fixture()
  const counts = observe(root, (reader) => ({ ...reader, read: async () => 1 }))
  await expect(
    file(async () => {
      throw new Error('unexpected write')
    }),
  ).rejects.toThrow(/read all/)
  expect(counts.closed).toBe(1)
})

test('closes the file on write failure and on cancellation during the final write', async () => {
  const { root, file, controller } = await fixture()
  const counts = observe(root)
  const failure = new Error('full')
  await expect(
    file(async () => {
      throw failure
    }),
  ).rejects.toBe(failure)
  const stop = new Error('stop')
  await expect(file(async () => controller.abort(stop))).rejects.toBe(stop)
  await expect(file()).rejects.toBe(stop)
  expect(counts).toEqual({ opened: 2, reads: 2, closed: 2 })
})

test('archives all directory pages, modes, dates, long names, empty entries and dotfiles', async () => {
  const bytes = Uint8Array.of(0, 0xff, 0xfa)
  const { root, folder, replace } = await fixture(bytes)
  const nested = '/📁/' + 'étude'.repeat(30)
  await root.mkdir(FOLDER + '/empty', { mode: 0o700 })
  await root.mkdir(FOLDER + '/📁')
  await replace(FOLDER + nested, new Uint8Array())
  await root.chmod(FILE, 0o751)
  const mtime = new Date('2025-05-06T12:34:56Z')
  const mtimeNs = BigInt(mtime.getTime()) * 1_000_000n
  await root.setTimes(FILE, { mtimeNs })
  await root.setTimes(FOLDER, { mtimeNs })
  const list = root.readdir
  root.readdir = (path) => list(path, { pageEntries: 1 })
  const chunks: Uint8Array<ArrayBuffer>[] = []
  await folder(async (chunk) => {
    chunks.push(chunk)
  })
  const entries = await unpackTar(await new Blob(chunks).arrayBuffer(), { strict: true })
  expect(entries).toHaveLength(5)
  expect(entries[0]?.header).toMatchObject({ name: 'docs/', type: 'directory', mtime })
  const byName = new Map(entries.map((item) => [item.header.name, item]))
  expect(byName.get('docs/📁/')?.header.type).toBe('directory')
  expect(byName.get('docs/empty/')?.header).toMatchObject({ type: 'directory', mode: 0o700 })
  expect(byName.get('docs/.data')?.header).toMatchObject({ type: 'file', mode: 0o751, mtime })
  expect(byName.get('docs/.data')?.data).toEqual(bytes)
  expect(byName.get('docs' + nested)?.data).toEqual(new Uint8Array())
})

test('fails the whole archive on a link, malformed bytes, or an unsafe component', async () => {
  const { root, folder } = await fixture()
  const link = FOLDER + '/link'
  await root.symlink('/other', link)
  await expect(folder()).rejects.toThrow(/symbolic link.*docs\/link/)
  await root.unlink(link)
  const invalid = new Uint8Array(encode(FOLDER + '/').length + 1)
  invalid.set(encode(FOLDER + '/'))
  invalid[invalid.length - 1] = 0xff
  for (const path of [invalid, FOLDER + '/bad\\name', FOLDER + '/C:', FOLDER + '/\uFEFF..']) {
    await root.mkdir(path)
    await expect(folder()).rejects.toThrow(/unsafe name/)
    await root.rmdir(path)
  }
})

test('reports unsupported special entries instead of omitting them', async () => {
  const { root, folder } = await fixture()
  root.readdir = async function* () {
    yield [{ name: encode('pipe'), kind: 'fifo', ino: 42n }]
  }
  await expect(folder()).rejects.toThrow(/docs\/pipe/)
})

test('an archive read failure releases both the revision and the directory listing', async () => {
  const { root, folder } = await fixture()
  const list = root.readdir
  let released = false
  root.readdir = async function* (path) {
    try {
      yield* list(path)
    } finally {
      released = true
    }
  }
  const failure = new Error('read failed')
  const counts = observe(root, (reader) => ({ ...reader, read: () => Promise.reject(failure) }))
  await expect(folder()).rejects.toBe(failure)
  expect(counts.closed).toBe(1)
  expect(released).toBe(true)
})

test('stops and joins a backpressured archive producer on destination failure', async () => {
  const { root, folder } = await fixture(new Uint8Array(10 * MIB))
  const filled = Promise.withResolvers<void>()
  const counts = observe(root, (reader) => ({
    ...reader,
    async read(bytes, offset) {
      const read = await reader.read(bytes, offset)
      // modern-tar stops the producer when its 8 MiB queue fills.
      if (offset + BigInt(read) >= BigInt(8 * MIB)) filled.resolve()
      return read
    },
  }))
  const full = new Error('out of space')
  const fail = async () => {
    await filled.promise
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(counts.closed).toBe(0)
    throw full
  }
  await expect(folder(fail)).rejects.toBe(full)
  expect(counts.closed).toBe(1)
})

test('cancellation during a read discards those bytes and closes the revision', async () => {
  const { root, file, controller } = await fixture()
  const stop = new Error('cancelled')
  const counts = observe(root, (reader) => ({
    ...reader,
    async read(bytes, offset) {
      const read = await reader.read(bytes, offset)
      controller.abort(stop)
      return read
    },
  }))
  let written = false
  await expect(
    file(async () => {
      written = true
    }),
  ).rejects.toBe(stop)
  expect(written).toBe(false)
  expect(counts.closed).toBe(1)
})

test('detects a folder swapped while listing, before opening a replacement child', async () => {
  const { root, folder, replace } = await fixture()
  const counts = observe(root)
  const list = root.readdir
  root.readdir = async function* (path) {
    await root.rename(FOLDER, 'old')
    await root.mkdir(FOLDER)
    await replace(FILE, encode('replacement'))
    yield* list(path)
  }
  await expect(folder()).rejects.toThrow(/changed/)
  expect(counts.opened).toBe(0)
})

test('cancelling a folder during a body write closes the active revision', async () => {
  const { root, controller, folder } = await fixture(new Uint8Array(2 * MIB))
  const counts = observe(root)
  const stop = new Error('cancelled')
  const cancel = async (bytes: Uint8Array) => {
    if (bytes.length > 1024) controller.abort(stop)
  }
  await expect(folder(cancel)).rejects.toBe(stop)
  expect(counts.closed).toBe(1)
})
