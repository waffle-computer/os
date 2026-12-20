import { expect, test } from 'bun:test'
import { Errno } from '@waffle-os/runtime'
import { imagePath, PYTHON, PYTHON_STDLIB_KEY } from '../../src/session/catalog'
import { decode, encode, rooted } from '../../src/session/disk'
import { readManifest } from '../../src/session/inventory'
import { LINE_EDITOR_READS } from '../../src/session/shell-startup'
import { Phase } from '../../src/session/state'
import type { fixture } from './fixture'
import {
  ALIAS,
  archiveUrl,
  descriptor,
  FAILED,
  GREP,
  MOVED,
  PROGRAM,
  programs,
  PYTHON_ARGV0,
  setPayloadUrl,
} from './fixtures/pending'
import { intercept } from './fixtures/publication'

const signal = new AbortController().signal

async function missingPython() {
  const app = programs(PYTHON)
  const { session, disk } = app
  await session.open()
  await expect(session.installProgram(PYTHON)).rejects.toThrow('length mismatch')
  const { generation } = await session.status()
  await rooted(await disk, (root) => root.unlink(imagePath(generation) + PYTHON_ARGV0))
  return { ...app, generation }
}

test('reopen repairs a missing pending Python and waits for the library before filling it', async () => {
  const { session, platform, disk, boots, generation } = await missingPython()
  await session.close()
  await session.open()
  expect(session.state.phase).toBe(Phase.Ready)
  expect(boots).toHaveLength(2)
  const repaired = await session.status()
  expect(repaired.held).toEqual([generation])
  const path = imagePath(repaired.generation) + PYTHON_ARGV0
  const before = await rooted(await disk, (root) => root.stat(path))
  expect(before.pending).toBe(true)
  await expect(session.installProgram(PYTHON)).rejects.toThrow('length mismatch')
  setPayloadUrl(platform.image, PYTHON_STDLIB_KEY, archiveUrl)
  await session.installProgram(PYTHON)
  const ready = await session.status()
  await rooted(await disk, async (root) => {
    expect((await readManifest(root, ready.generation)).payloads?.[PYTHON_STDLIB_KEY]).toBe(
      descriptor.sha256,
    )
    const file = await root.stat(imagePath(ready.generation) + PYTHON_ARGV0)
    expect(file.ino).toBe(before.ino)
    expect(file.pending).toBeUndefined()
  })
  await session.close()
})

async function moveGrep(keepAlias: boolean, ...others: string[]) {
  const app = programs(GREP, ...others)
  const { session, platform, disk } = app
  platform.image.urls.grep = FAILED
  await session.open()
  await expect(session.installProgram(GREP)).rejects.toThrow('length mismatch')
  const { generation } = await session.status()
  const base = imagePath(generation)
  const file = await rooted(await disk, async (root) => {
    const info = await root.stat(base + PROGRAM)
    expect(info.pending).toBe(true)
    await root.rename(base + PROGRAM, MOVED)
    if (!keepAlias) await root.unlink(base + ALIAS)
    return { ...info, sha256: platform.image.units[0]!.file.sha256 }
  })
  platform.image.urls.grep = 'data:,grep'
  return { ...app, base, generation, file }
}

test('install after reopen fills a surviving hard link and its renamed sibling', async () => {
  const { session, disk, base, file } = await moveGrep(true)
  await session.close()
  await session.open()
  await session.installProgram(ALIAS)
  const next = imagePath((await session.status()).generation)
  await rooted(await disk, async (root) => {
    expect((await root.stat(base + ALIAS)).pending).toBeUndefined()
    expect((await root.stat(next + PROGRAM)).ino).toBe(file.ino)
    expect((await root.stat(next + ALIAS)).ino).toBe(file.ino)
    expect(decode((await root.readFile(MOVED)).bytes)).toBe(GREP)
  })
  await session.close()
})

test('a moved pending file with no catalog names can be served after a new install', async () => {
  const { session, disk, pendingCalls, file } = await moveGrep(false)
  await session.close()
  await session.open()
  await session.installProgram(GREP)
  const { handler } = pendingCalls.at(-1)!
  await expect(handler({ ...file, sha256: '0'.repeat(64) }, signal)).rejects.toThrow('Unknown')
  await expect(handler({ ...file, size: file.size + 1n }, signal)).rejects.toThrow('Unknown')
  await Promise.all([handler(file, signal), handler(file, signal)])
  const next = imagePath((await session.status()).generation)
  await rooted(await disk, async (root) => {
    expect((await root.stat(next + PROGRAM)).ino).not.toBe(file.ino)
    expect(decode((await root.readFile(MOVED)).bytes)).toBe(GREP)
  })
  const stale = await handler(file, signal).catch((error: unknown) => error)
  expect(stale).toMatchObject({ errno: Errno.ESTALE })
  await session.close()
})

const Alias = { Kept: 'with a surviving hard link', Gone: 'without a catalog name' } as const
test.each(Object.values(Alias))('a moved inode survives the Python switch %s', async (alias) => {
  const keepAlias = alias === Alias.Kept
  const { session, platform, pendingCalls, base, disk, generation, file } = await moveGrep(
    keepAlias,
    PYTHON,
  )
  await expect(session.installProgram(PYTHON)).rejects.toThrow('length mismatch')
  setPayloadUrl(platform.image, PYTHON_STDLIB_KEY, archiveUrl)
  await session.installProgram(PYTHON)
  const after = await session.status()
  expect(after.generation).not.toBe(generation)
  expect(after.held).toEqual([generation])
  const selected = imagePath(after.generation)
  const moved = await rooted(await disk, (root) => root.stat(MOVED))
  expect(moved).toMatchObject({ ino: file.ino, pending: true })
  if (keepAlias) expect(after).toMatchObject({ installed: 1, failed: 1 })
  await pendingCalls.at(-1)!.handler({ ...moved, sha256: file.sha256 }, signal)
  await session.installProgram(ALIAS)
  expect(await session.status()).toMatchObject({ installed: 2, failed: 0 })
  await rooted(await disk, async (root) => {
    const program = await root.stat(selected + PROGRAM)
    expect(program.ino === file.ino).toBe(keepAlias)
    expect((await root.stat(selected + ALIAS)).ino).toBe(program.ino)
    if (keepAlias) expect((await root.stat(base + ALIAS)).ino).toBe(file.ino)
    expect((await root.stat(MOVED)).ino).toBe(file.ino)
    expect(decode((await root.readFile(MOVED)).bytes)).toBe(GREP)
    expect(decode((await root.readFile(selected + ALIAS)).bytes)).toBe(GREP)
  })
  await session.close()
})

test('publishing the library holds a replacement and schedules the new program inode', async () => {
  const { session, disk, platform } = programs(GREP, PYTHON)
  platform.image.urls.grep = FAILED
  await session.open()
  await expect(session.installProgram(GREP)).rejects.toThrow('length mismatch')
  await expect(session.installProgram(PYTHON)).rejects.toThrow('length mismatch')
  const { generation } = await session.status()
  const base = imagePath(generation)
  await rooted(await disk, async (root) => {
    await root.rename(base + PROGRAM, MOVED)
    await root.unlink(base + ALIAS)
    const file = await root.open(base + PROGRAM, { access: 'write', create: true, exclusive: true })
    await file.write(encode('mine'))
    await file.close()
  })
  platform.image.urls.grep = 'data:,grep'
  await session.installProgram(GREP)
  setPayloadUrl(platform.image, PYTHON_STDLIB_KEY, archiveUrl)
  await session.installProgram(PYTHON)
  await session.installProgram(GREP)
  const updated = await session.status()
  expect(updated).toMatchObject({ held: [generation], installed: 2, pending: 0, failed: 0 })
  await rooted(await disk, async (root) => {
    const current = imagePath(updated.generation)
    expect(decode((await root.readFile(base + PROGRAM)).bytes)).toBe('mine')
    expect(decode((await root.readFile(MOVED)).bytes)).toBe(GREP)
    expect(decode((await root.readFile(current + PROGRAM)).bytes)).toBe(GREP)
    expect((await root.stat(current + ALIAS)).ino).toBe((await root.stat(current + PROGRAM)).ino)
  })
  await session.close()
})

// Interpose just before the first stage is returned. The download has completed,
// but no bytes can have reached the target inode yet.
function holdStage(fs: ReturnType<typeof fixture>['fs']) {
  const reached = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  intercept(fs, (root) => {
    const stage = root.stageFile.bind(root)
    root.stageFile = async (options) => {
      const result = await stage(options)
      reached.resolve()
      await release.promise
      return result
    }
  })
  return { reached: reached.promise, release: release.resolve }
}

const PROMPT = encode(`${LINE_EDITOR_READS}~ $ `)

async function reopenHoldingStage() {
  const moved = await moveGrep(false)
  await moved.session.close()
  const hold = holdStage(moved.fs)
  await moved.session.open()
  moved.boots.at(-1)!.consoleHandle.pushOutput(PROMPT)
  await moved.session.console.ready
  await hold.reached
  return { ...moved, hold }
}

test('a moved request shares the active download, with independent identity checks and cancellation', async () => {
  const { session, platform, disk, file, pendingCalls, hold } = await reopenHoldingStage()
  try {
    // A second download would now fail.
    platform.image.urls.grep = FAILED
    const { handler } = pendingCalls.at(-1)!
    const cancelled = new AbortController()
    const first = handler(file, cancelled.signal)
    const second = handler(file, signal)
    cancelled.abort(new Error('interrupted'))
    await expect(first).rejects.toThrow('interrupted')
    const wrongVersion = { ...file.version, content: 'wrong' }
    const wrongFile = { ...file.version, file: 'wrong' }
    await expect(handler({ ...file, version: wrongVersion }, signal)).rejects.toThrow('Unknown')
    await expect(handler({ ...file, version: wrongFile }, signal)).rejects.toThrow('Unknown')
    await expect(handler({ ...file, ino: file.ino + 1n }, signal)).rejects.toThrow('Unknown')
    hold.release()
    await Promise.all([second, session.installProgram(GREP)])
    expect(await session.status()).toMatchObject({ installed: 1, failed: 0 })
    const saved = await rooted(await disk, (root) => root.readFile(MOVED))
    expect(decode(saved.bytes)).toBe(GREP)
  } finally {
    hold.release()
    await session.close()
  }
})

test('replacing a moved inode mid-fill cannot redirect its bytes or fail the selected install', async () => {
  const { session, disk, file, pendingCalls, hold } = await reopenHoldingStage()
  try {
    const request = pendingCalls
      .at(-1)!
      .handler(file, signal)
      .catch((error: unknown) => error)
    await rooted(await disk, async (root) => {
      await root.unlink(MOVED)
      const replacement = await root.open(MOVED, { access: 'write', create: true, exclusive: true })
      await replacement.write(encode('kept'))
      await replacement.close()
    })
    hold.release()
    await session.installProgram(GREP)
    expect(await request).toMatchObject({ errno: Errno.ESTALE })
    expect(await session.status()).toMatchObject({ installed: 1, failed: 0 })
    const saved = await rooted(await disk, (root) => root.readFile(MOVED))
    expect(decode(saved.bytes)).toBe('kept')
  } finally {
    hold.release()
    await session.close()
  }
})

test('stopping during a moved-only fill joins it and leaves the same inode for a new owner', async () => {
  const { session, fs, disk, file, pendingCalls } = await moveGrep(false)
  await session.close()
  await session.open()
  await session.installProgram(GREP)
  const hold = holdStage(fs)
  session.onStopping = async () => hold.release()
  const request = pendingCalls
    .at(-1)!
    .handler(file, signal)
    .catch((error: unknown) => error)
  await hold.reached
  await session.close()
  expect(await request).toBeInstanceOf(Error)
  const pending = await rooted(await disk, (root) => root.stat(MOVED))
  expect(pending).toMatchObject({ ino: file.ino, pending: true })
  await session.open()
  await pendingCalls.at(-1)!.handler(file, signal)
  const saved = await rooted(await disk, (root) => root.readFile(MOVED))
  expect(decode(saved.bytes)).toBe(GREP)
  await session.close()
})

test('a reset pinned to an inconsistent generation cannot publish a repair', async () => {
  const { session, disk, boots, generation } = await missingPython()
  await session.resetHome()
  expect(session.state.phase).toBe(Phase.Failed)
  expect(session.state.message).toContain('Cannot upgrade during reset')
  expect(boots).toHaveLength(1)
  const current = await rooted(await disk, (root) => root.readlink('.waffle/current'))
  expect(decode(current)).toBe('images/' + generation)
  await session.close()
})

test('an intact inventory reopens without walking the image or reading program bytes', async () => {
  const { session, fs, platform } = programs(GREP)
  await session.open()
  await session.installProgram(GREP)
  const { generation } = await session.status()
  await session.close()
  platform.image.urls.grep = FAILED
  const base = imagePath(generation)
  const unexpected: string[] = []
  intercept(fs, (root) => {
    const list = root.readdir.bind(root)
    const read = root.readFile.bind(root)
    root.readdir = (path, options) => {
      if (String(path).startsWith(base)) unexpected.push(String(path))
      return list(path, options)
    }
    root.readFile = (path, options) => {
      if (path === base + PROGRAM || path === base + ALIAS) unexpected.push(path)
      return read(path, options)
    }
  })
  await session.open()
  await session.installProgram(GREP)
  expect(await session.status()).toMatchObject({ generation, installed: 1 })
  expect(unexpected).toEqual([])
  await session.close()
})
