import { expect, test } from 'bun:test'
import {
  CONTROL,
  CURRENT,
  FASTFETCH,
  FASTFETCH_CONFIG_KEY,
  FASTFETCH_CONFIG_MOUNT,
  FASTFETCH_CONFIG_PATH,
  FASTFETCH_PROGRAM_PATH,
  imagePath,
  type Image,
} from '../../src/session/catalog'
import { decode, rooted, stat } from '../../src/session/disk'
import { readManifest } from '../../src/session/inventory'
import { selection } from '../../src/session/ownership'
import { fixture } from './fixture'
import { fastfetchImage } from './fixtures/fastfetch'
import { intercept } from './fixtures/publication'

const signal = new AbortController().signal
const JOURNAL = CONTROL + '/pending'
const TEXT = '{"modules":["os","kernel"]}'
const PREFIXES = [FASTFETCH_CONFIG_MOUNT + '/', '/' + CURRENT + FASTFETCH_CONFIG_MOUNT + '/']
const BINARY = '/fastfetch.wasm'
const ARCHIVE = '/fastfetch-config.tgz'

function trackDownloads(image: Image) {
  const descriptor = image.payloads[FASTFETCH_CONFIG_KEY]!
  const program = image.urls[FASTFETCH]!
  const requests: string[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url)
      requests.push(pathname)
      if (pathname === BINARY) return fetch(program)
      if (pathname === ARCHIVE) return fetch(descriptor.url)
      return new Response(null, { status: 404 })
    },
  })
  const url = server.url.origin + ARCHIVE
  image.urls[FASTFETCH] = server.url.origin + BINARY
  image.payloads = { [FASTFETCH_CONFIG_KEY]: { ...descriptor, url } }
  return { requests, server }
}

test.each(PREFIXES)(
  'lazy access under %s publishes the profile before the first fill',
  async (prefix) => {
    const image = fastfetchImage(TEXT)
    const { requests, server } = trackDownloads(image)
    const { session, lazyCalls, disk } = fixture(image)
    try {
      await session.open()
      const before = await session.status()
      expect(before).toMatchObject({ pending: 1, installed: 0 })
      const queued = await rooted(await disk, async (root) => {
        const record = await readManifest(root, before.generation)
        expect(record.payloads).toEqual({})
        expect(record.files).toEqual([image.units[0]!.file])
        return root.stat(imagePath(before.generation) + FASTFETCH_PROGRAM_PATH)
      })
      expect(queued.pending).toBe(true)
      const registration = lazyCalls[0]!
      expect(registration.spec.prefixes).toEqual(PREFIXES)
      await registration.materialize(FASTFETCH_CONFIG_MOUNT + '-other/config.jsonc', signal)
      expect(requests).toEqual([])
      await registration.materialize(prefix + 'config.jsonc', signal)
      expect(requests).toEqual([BINARY, ARCHIVE])
      expect(registration.marked).toEqual([{ prefixes: PREFIXES }])
      const after = await session.status()
      expect(after).toMatchObject({ pending: 0, installed: 1, held: [] })
      expect(after.generation).not.toBe(before.generation)
      await rooted(await disk, async (root) => {
        const base = imagePath(after.generation)
        expect(decode((await root.readFile(base + FASTFETCH_CONFIG_PATH)).bytes)).toBe(TEXT)
        const program = await root.stat(base + FASTFETCH_PROGRAM_PATH)
        expect(program.ino).toBe(queued.ino)
        expect(program.pending).toBeUndefined()
      })
    } finally {
      await Promise.all([session.close(), server.stop(true)])
    }
  },
)

function blockArchive(image: Image) {
  const descriptor = image.payloads[FASTFETCH_CONFIG_KEY]!
  image.payloads = { [FASTFETCH_CONFIG_KEY]: { ...descriptor, url: 'data:,blocked' } }
}

function refuseFill(fs: ReturnType<typeof fixture>['fs'], generation: string, refused: Error) {
  intercept(fs, (root) => {
    root.fillPending = async (target) => {
      const { id } = await selection(root)
      expect(id).not.toBe(generation)
      expect(await stat(root, JOURNAL)).toBeUndefined()
      const base = imagePath(id!)
      expect(decode((await root.readFile(base + FASTFETCH_CONFIG_PATH)).bytes)).toBe(TEXT)
      expect(await root.stat(base + FASTFETCH_PROGRAM_PATH)).toMatchObject({
        ino: target.ino,
        pending: true,
      })
      throw refused
    }
  })
}

test('a failed fill keeps the published profile and executable inode for explicit retry', async () => {
  const image = fastfetchImage(TEXT)
  const { session, fs, disk, lazyCalls } = fixture(image)
  const open = fs.root
  const refused = new Error('fill refused')
  try {
    await session.open()
    const first = await session.status()
    refuseFill(fs, first.generation, refused)
    const error = await session.installProgram(FASTFETCH).catch((cause: unknown) => cause)
    expect(error).toBe(refused)
    const failed = await session.status()
    expect(failed).toMatchObject({ failed: 1, installed: 0 })
    expect(lazyCalls[0]!.marked).toEqual([{ prefixes: PREFIXES }])
    fs.root = open
    blockArchive(image)
    await session.installProgram(FASTFETCH)
    expect(await session.status()).toMatchObject({
      generation: failed.generation,
      installed: 1,
      failed: 0,
    })
    const path = imagePath(failed.generation) + FASTFETCH_PROGRAM_PATH
    expect((await rooted(await disk, (root) => root.stat(path))).pending).toBeUndefined()
  } finally {
    await session.close()
  }
})

function stopAfterSwitch({ fs, session }: ReturnType<typeof fixture>) {
  intercept(fs, (root) => {
    const replace = root.replaceSymlink.bind(root)
    root.replaceSymlink = async (...args) => {
      const result = await replace(...args)
      void session.close()
      return result
    }
  })
}

test('interruption after the durable switch recovers the pending program without fetching the profile again', async () => {
  const image = fastfetchImage(TEXT)
  const app = fixture(image)
  const { session, disk, fs, lazyCalls } = app
  const open = fs.root
  try {
    await session.open()
    const prior = await session.status()
    stopAfterSwitch(app)
    const error = await session.installProgram(FASTFETCH).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(Error)
    await session.close()
    fs.root = open
    const selected = await rooted(await disk, async (root) => {
      const { id } = await selection(root)
      expect(id).not.toBe(prior.generation)
      expect(await stat(root, JOURNAL)).toBeDefined()
      const base = imagePath(id!)
      expect((await root.stat(base + FASTFETCH_PROGRAM_PATH)).pending).toBe(true)
      expect(decode((await root.readFile(base + FASTFETCH_CONFIG_PATH)).bytes)).toBe(TEXT)
      return id!
    })
    blockArchive(image)
    await session.open()
    expect(await session.status()).toMatchObject({
      generation: selected,
      held: [prior.generation],
      pending: 1,
      installed: 0,
    })
    expect(lazyCalls).toHaveLength(1)
    expect(await rooted(await disk, (root) => stat(root, JOURNAL))).toBeUndefined()
    await session.installProgram(FASTFETCH)
    expect(await session.status()).toMatchObject({ generation: selected, installed: 1 })
  } finally {
    await session.close()
  }
})
