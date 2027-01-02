import { expect, test } from 'bun:test'
import type { RootedFilesystem } from '@waffle-os/runtime'
import { sha256Hex } from '../../scripts/release-pin'
import {
  CURRENT,
  FASTFETCH,
  FASTFETCH_CONFIG_KEY,
  FASTFETCH_CONFIG_PATH,
  FASTFETCH_PROGRAM_PATH,
  imagePath,
  Mode,
  STAMP,
  type Manifest,
} from '../../src/session/catalog'
import { decode, DURABLE, encode, rooted, stat } from '../../src/session/disk'
import { readManifest } from '../../src/session/inventory'
import { fixture } from './fixture'
import { fastfetchImage } from './fixtures/fastfetch'
import { intercept } from './fixtures/publication'

const ORIGINAL = '{"modules":["os"]}'
const CHANGED = '{"modules":["wm"]}'
const UPDATED = '{"modules":["shell"]}'
const BLOCKED = 'data:,must-not-fetch'

async function installed() {
  const app = fixture(fastfetchImage(ORIGINAL))
  const { session, disk } = app
  try {
    await session.open()
    await session.installProgram(FASTFETCH)
    await session.close()
    await session.open()
    expect(await session.cleanImages(async () => false)).toBe(true)
    const { generation } = await session.status()
    const record = await rooted(await disk, (root) => readManifest(root, generation))
    return { ...app, record, base: imagePath(generation) }
  } finally {
    await session.close()
  }
}

async function replace(root: RootedFilesystem, path: string, text: string) {
  const { version } = await root.stat(path)
  await root.replaceFile(path, encode(text), {
    durability: DURABLE,
    operation: crypto.randomUUID(),
    ifVersion: version,
    mode: Mode.Data,
  })
}

async function forge(root: RootedFilesystem, record: Manifest, text: string) {
  const base = imagePath(record.generation)
  const files = record.files.map((file) => {
    if (file.path !== FASTFETCH_CONFIG_PATH) return file
    return { ...file, bytes: Buffer.byteLength(text), sha256: sha256Hex(text) }
  })
  await replace(root, base + FASTFETCH_CONFIG_PATH, text)
  await replace(root, base + '/' + STAMP, JSON.stringify({ ...record, files }))
}

test('a saved profile requires the archive digest and the Fastfetch executable', async () => {
  const { disk, record, base } = await installed()
  const program = record.files.find((file) => file.path === FASTFETCH_PROGRAM_PATH)!
  const config = record.files.find((file) => file.path === FASTFETCH_CONFIG_PATH)!
  const invalid = [
    { image: [record.image] },
    { installed: [] },
    { payloads: {} },
    { files: [program] },
    { files: [config] },
    { files: [program, { ...config, mode: Mode.Executable }] },
    { files: [program, { ...config, sha256: [config.sha256] }] },
    { links: [{ path: '/bin/alias', target: FASTFETCH_PROGRAM_PATH }] },
  ]
  await rooted(await disk, async (root) => {
    for (const change of invalid) {
      await replace(root, base + '/' + STAMP, JSON.stringify({ ...record, ...change }))
      const error = await readManifest(root, record.generation).catch((cause: unknown) => cause)
      expect(error).toBeInstanceOf(Error)
      expect(String(error)).toContain(STAMP)
    }
  })
})

test('a forged profile and matching manifest stay held through repair, decline and a stale confirmation', async () => {
  const { session, platform, disk, record, base } = await installed()
  const fs = await disk
  const path = base + FASTFETCH_CONFIG_PATH
  await rooted(fs, (root) => forge(root, record, CHANGED))
  platform.image.urls[FASTFETCH] = BLOCKED
  try {
    await session.open()
    const repair = await session.status()
    expect(repair).toMatchObject({ installed: 0, pending: 1, held: [record.generation] })
    await rooted(fs, async (root) => {
      expect(await stat(root, imagePath(repair.generation) + FASTFETCH_CONFIG_PATH)).toBeUndefined()
      expect(decode((await root.readFile(path)).bytes)).toBe(CHANGED)
    })
    await session.installProgram(FASTFETCH)
    const current = imagePath((await session.status()).generation)
    expect(
      await rooted(fs, (root) => root.readFile(current + FASTFETCH_CONFIG_PATH)),
    ).toMatchObject({
      bytes: encode(ORIGINAL),
    })
    const decline = await session.cleanImages(async (paths) => {
      expect(paths).toEqual(['/' + path])
      return false
    })
    expect(decline).toBe(false)
    const stale = session.cleanImages(async () => {
      await rooted(fs, (root) => forge(root, record, UPDATED))
      return true
    })
    expect(await stale.catch((error: unknown) => error)).toEqual(
      new Error('Files changed. Review them again.'),
    )
    expect((await session.status()).held).toEqual([record.generation])
    const accepted = await session.cleanImages(async (paths) => {
      expect(paths).toEqual(['/' + path])
      return true
    })
    expect(accepted).toBe(true)
    expect(await rooted(fs, (root) => stat(root, base))).toBeUndefined()
  } finally {
    await session.close()
  }
})

test.each([{ uid: 1000 }, { gid: 1000 }])(
  'wrong profile ownership %j forces a new download on warm boot',
  async (metadata) => {
    const { disk, session, record, fs, base } = await installed()
    // The disk fixture creates every file as root. Vary the reported ownership of just this file.
    intercept(fs, (root) => {
      const read = root.stat.bind(root)
      root.stat = async (path, options) => {
        const entry = await read(path, options)
        return path === base + FASTFETCH_CONFIG_PATH ? { ...entry, ...metadata } : entry
      }
    })
    try {
      await session.open()
      expect(await session.status()).toMatchObject({ held: [record.generation], pending: 1 })
      await session.installProgram(FASTFETCH)
      const current = imagePath((await session.status()).generation)
      const diskFs = await disk
      const inode = (path: string) => rooted(diskFs, async (root) => (await root.stat(path)).ino)
      expect(await inode(current + FASTFETCH_CONFIG_PATH)).not.toBe(
        await inode(base + FASTFETCH_CONFIG_PATH),
      )
    } finally {
      await session.close()
    }
  },
)

test('a mode change between the profile stat and read cannot pass warm verification', async () => {
  const { session, record, fs, base } = await installed()
  intercept(fs, (root) => {
    const read = root.readFile.bind(root)
    root.readFile = async (path, options) => {
      if (path === base + FASTFETCH_CONFIG_PATH) await root.chmod(path, Mode.Private)
      return read(path, options)
    }
  })
  try {
    await session.open()
    expect(await session.status()).toMatchObject({ held: [record.generation], pending: 1 })
  } finally {
    await session.close()
  }
})

test.each([
  { upgrade: true, edited: false },
  { upgrade: true, edited: true },
  { upgrade: false, edited: true },
])('only unchanged bytes can supply the next profile %j', async ({ upgrade, edited }) => {
  const { session, record, platform, disk, base } = await installed()
  const fs = await disk
  const path = base + FASTFETCH_CONFIG_PATH
  const before = await rooted(fs, async (root) => {
    if (edited) await replace(root, path, CHANGED)
    return root.stat(path)
  })
  const next = fastfetchImage(ORIGINAL)
  if (upgrade) next.id = sha256Hex('another image')
  next.urls[FASTFETCH] = BLOCKED
  const descriptor = next.payloads[FASTFETCH_CONFIG_KEY]!
  next.payloads = { [FASTFETCH_CONFIG_KEY]: { ...descriptor, url: BLOCKED } }
  platform.image = next
  try {
    await session.open()
    const after = await session.status()
    expect(after.generation).not.toBe(record.generation)
    expect(after.held).toEqual(edited ? [record.generation] : [])
    expect(after.installed).toBe(edited ? 0 : 1)
    const current = imagePath(after.generation) + FASTFETCH_CONFIG_PATH
    const entry = await rooted(fs, (root) => stat(root, current))
    expect(entry?.ino).toBe(edited ? undefined : before.ino)
  } finally {
    await session.close()
  }
})

test('a profile-only upgrade reuses verified executable bytes and remounts the new profile offline', async () => {
  const { session, platform, disk, record, lazyCalls } = await installed()
  const next = fastfetchImage(UPDATED)
  next.urls[FASTFETCH] = BLOCKED
  platform.image = next
  try {
    await session.open()
    const pending = await session.status()
    expect(pending).toMatchObject({ installed: 0, pending: 1, held: [record.generation] })
    expect(pending.generation).not.toBe(record.generation)
    await session.installProgram(FASTFETCH)
    const after = await session.status()
    expect(after).toMatchObject({ installed: 1, pending: 0 })
    const base = imagePath(after.generation)
    const descriptor = next.payloads[FASTFETCH_CONFIG_KEY]!
    await rooted(await disk, async (root) => {
      const current = await readManifest(root, after.generation)
      expect(current.payloads[FASTFETCH_CONFIG_KEY]).toBe(descriptor.sha256)
      expect(decode((await root.readFile(base + FASTFETCH_CONFIG_PATH)).bytes)).toBe(UPDATED)
      expect(await root.readlink(FASTFETCH_CONFIG_PATH.slice(1))).toEqual(
        encode('/' + CURRENT + FASTFETCH_CONFIG_PATH),
      )
    })
    await session.close()
    next.payloads = { [FASTFETCH_CONFIG_KEY]: { ...descriptor, url: BLOCKED } }
    await session.open()
    await session.installProgram(FASTFETCH)
    expect(await session.status()).toMatchObject({ installed: 1, generation: after.generation })
    expect(lazyCalls).toHaveLength(2)
  } finally {
    await session.close()
  }
})
