import { expect, test } from 'bun:test'
import type { RootedFilesystem } from '@waffle-os/runtime'
import { sha256Hex } from '../../scripts/release-pin'
import { imagePath, PYTHON_STDLIB_KEY } from '../../src/session/catalog'
import { encode, rooted, stat } from '../../src/session/disk'
import { LINE_EDITOR_READS } from '../../src/session/shell-startup'
import { VALID_ENTRIES } from './fixtures/python-archive'
import { fixture } from './fixture'
import { receipt } from './fixtures/receipt'
import { BLENDER, BLENDER_CONFIG_PATH, dualFamilyImage, makeUnit } from './fixtures/payloads'

test('lazy payload demand retries, survives reload and retires when omitted from the next image', async () => {
  const { image, py, bl, resources } = dualFamilyImage({ id: '1' })
  image.units = [py.unit, { ...bl.unit, onDemand: true }]
  const { session, platform, lazyCalls, disk } = fixture(image)
  const signal = new AbortController().signal
  const full = image.payloads
  image.payloads = {
    ...full,
    [resources.descriptor.key]: { ...resources.descriptor, url: 'data:,bad' },
  }
  try {
    await session.open()
    await expect(session.installProgram(BLENDER)).rejects.toThrow(/length mismatch/)
    expect(await session.status()).toMatchObject({ onDemand: 0, failed: 1, pending: 1 })
    image.payloads = full
    await lazyCalls[0]!.materialize(BLENDER_CONFIG_PATH, signal)
    const installed = await session.status()
    expect(installed).toMatchObject({ onDemand: 0, failed: 0, installed: 1 })
    await session.close()
    await session.open()
    // Reclaim the previous boot's live hold without starting the optional downloads.
    expect(await session.cleanImages(async () => false)).toBe(true)
    expect(await session.status()).toMatchObject({
      generation: installed.generation,
      installed: 1,
      onDemand: 0,
    })
    await session.close()
    platform.image = {
      ...image,
      id: '2'.repeat(64),
      units: [py.unit],
      payloads: { [PYTHON_STDLIB_KEY]: full[PYTHON_STDLIB_KEY]! },
    }
    await session.open()
    expect(await session.status()).toMatchObject({ total: 1, onDemand: 0, held: [] })
    await rooted(await disk, async (root) => {
      expect(await stat(root, imagePath(installed.generation))).toBeUndefined()
      expect(await stat(root, 'usr/share/blender')).toBeUndefined()
    })
    await session.close()
    platform.image = image
    await session.open()
    expect(await session.status()).toMatchObject({ total: 2, onDemand: 1, installed: 0, held: [] })
  } finally {
    await session.close()
  }
})

async function editLastByte(root: RootedFilesystem, path: string, size: number) {
  const file = await root.open(path, { access: 'write' })
  try {
    await file.write(Uint8Array.of(2), { offset: BigInt(size - 1) })
  } finally {
    await file.close()
  }
}

test('a large installed program survives a payload upgrade and an edit to its last byte is held', async () => {
  const bytes = new Uint8Array(64 * 1024 * 1024 + 1)
  bytes[bytes.length - 1] = 1
  const output = { bytes: bytes.length, sha256: sha256Hex(bytes) }
  let requests = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch() {
      requests++
      return new Response(bytes)
    },
  })
  const { image, bl, py } = dualFamilyImage({ id: '3', blenderUrl: server.url.href })
  const unit = {
    ...bl.unit,
    onDemand: true as const,
    receipt: receipt(output),
    file: { ...bl.unit.file, ...output },
  }
  image.units = [py.unit, unit]
  const app = fixture(image)
  const { session, platform, disk } = app
  try {
    await session.open()
    await session.installProgram(BLENDER)
    await session.close()
    const update = dualFamilyImage({
      id: '4',
      blenderUrl: server.url.href,
      blenderEntries: [['settings.txt', 'updated']],
    })
    platform.image = { ...update.image, units: [py.unit, unit] }
    await session.open()
    await session.installProgram(BLENDER)
    expect(requests).toBe(1)
    const { generation } = await session.status()
    const path = imagePath(generation) + unit.file.path
    await session.close()
    // Reused files can have links in older images. Retire those images before editing the file.
    await session.open()
    expect(await session.cleanImages(async () => false)).toBe(true)
    expect(await session.status()).toMatchObject({ generation, held: [] })
    await session.close()
    await rooted(await disk, (root) => editLastByte(root, path, bytes.length))
    platform.image = image
    await session.open()
    await automaticPass(app)
    expect(await session.status()).toMatchObject({ onDemand: 1, held: [generation] })
    expect(requests).toBe(1)
  } finally {
    await server.stop(true)
    await session.close()
  }
}, 60000)

async function automaticPass({ session, boots }: ReturnType<typeof fixture>) {
  boots.at(-1)!.consoleHandle.pushOutput(encode(`${LINE_EDITOR_READS}~ $ `))
  await session.console.ready
  while ((await session.status()).pending) await Bun.sleep(1)
}

test('an installed program survives a shared library update and reload before first use', async () => {
  const first = dualFamilyImage({ id: '5' })
  const unit = { ...first.bl.unit, onDemand: true as const }
  first.image.units = [first.py.unit, unit]
  const app = fixture(first.image)
  const { session, platform, disk } = app
  try {
    await session.open()
    await session.installProgram(BLENDER)
    await session.close()
    const next = dualFamilyImage({
      id: '6',
      stdlibEntries: VALID_ENTRIES.concat([['usr/local/lib/python3.15/added.py', 'updated']]),
      blenderUrl: 'data:,offline',
      blenderResourcesUrl: 'data:,offline',
    })
    const unopened = makeUnit('viewer', 'viewer', '/usr/bin/viewer', [PYTHON_STDLIB_KEY])
    platform.image = {
      ...next.image,
      urls: { ...next.image.urls, viewer: 'data:,offline' },
      units: [next.py.unit, unit, { ...unopened.unit, onDemand: true }],
    }
    await session.open()
    await automaticPass(app)
    await session.close()
    await session.open()
    // Prove the installed command no longer needs any files from the prior image.
    expect(await session.cleanImages(async () => false)).toBe(true)
    const { generation } = await session.status()
    await session.installProgram(BLENDER)
    expect(await session.status()).toMatchObject({
      installed: 2,
      onDemand: 1,
      pending: 0,
      failed: 0,
      held: [],
    })
    await rooted(await disk, async (root) => {
      const base = imagePath(generation)
      expect((await root.readFile(base + unit.file.path)).bytes).toEqual(first.bl.bytes)
      expect((await root.stat(base + unopened.unit.file.path)).pending).toBe(true)
    })
  } finally {
    await session.close()
  }
}, 30000)

test('a failed automatic resource update can retry with the verified executable', async () => {
  const first = dualFamilyImage({ id: '7' })
  const unit = { ...first.bl.unit, onDemand: true as const }
  first.image.units = [first.py.unit, unit]
  const app = fixture(first.image)
  const { session, platform } = app
  try {
    await session.open()
    await session.installProgram(BLENDER)
    await session.close()
    const next = dualFamilyImage({
      id: '8',
      blenderEntries: [['config.txt', 'changed']],
      blenderUrl: 'data:,offline',
      blenderResourcesUrl: 'data:,corrupt',
    })
    platform.image = { ...next.image, units: [next.py.unit, unit] }
    await session.open()
    expect(await session.status()).toMatchObject({ pending: 2, onDemand: 0 })
    await automaticPass(app)
    expect(await session.status()).toMatchObject({ installed: 1, failed: 1, onDemand: 0 })
    const { descriptor, dataUrl } = next.resources
    platform.image.payloads = {
      ...next.image.payloads,
      [descriptor.key]: { ...descriptor, url: dataUrl },
    }
    await session.installProgram(BLENDER)
    expect(await session.status()).toMatchObject({ installed: 2, failed: 0, onDemand: 0 })
  } finally {
    await session.close()
  }
}, 30000)
