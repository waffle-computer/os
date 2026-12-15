import { afterEach, expect, test } from 'bun:test'
import type { RuntimeFilesystem } from '@waffle-os/runtime'
import { createTestFilesystem } from '@waffle-os/runtime/testing/filesystem'
import { Mode, type Image, type Unit } from '../../src/session/catalog'
import {
  DEMO_MANIFEST_SCHEMA,
  DEMO_MANIFEST_URL,
  PreviewDemos,
  type FetchLike,
} from '../../src/session/demos'
import { digest, Kind, names, rooted, stat, write } from '../../src/session/disk'
import { lookup } from '../../src/session/programs'
import type { Provisioner } from '../../src/session/provision'
import { fixture } from './fixture'

const disks: Array<Awaited<ReturnType<typeof createTestFilesystem>>> = []

afterEach(async () => {
  while (disks.length > 0) {
    await disks.pop()!.dispose()
  }
})

async function makeFs() {
  const fs = await createTestFilesystem({ storage: 'disk' })
  disks.push(fs)
  const runtimeFs = Object.assign(fs, {
    async stat(path: string) {
      const rel = path.replace(/^\/+/, '')
      const info = await rooted(fs as unknown as RuntimeFilesystem, (root) => stat(root, rel))
      return info ? { kind: info.kind } : undefined
    },
  }) as unknown as RuntimeFilesystem
  await rooted(runtimeFs, async (root) => {
    await root.mkdir('home', { mode: Mode.Executable })
    await root.mkdir('home/user', { mode: Mode.Executable })
  })
  return runtimeFs
}

async function readRootFile(fs: RuntimeFilesystem, relPath: string): Promise<Uint8Array> {
  return rooted(fs, async (root) => {
    const file = await root.open(relPath, { access: 'read' })
    try {
      const info = await root.stat(relPath, { follow: false })
      const buffer = new Uint8Array(Number(info.size))
      let offset = 0
      while (offset < buffer.length) {
        const count = await file.read(buffer.subarray(offset))
        if (count <= 0) break
        offset += count
      }
      return buffer.subarray(0, offset)
    } finally {
      await file.close()
    }
  })
}

function fakeWasm(seed: number) {
  return Uint8Array.of(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, seed)
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

function mockFetchOf(handler: (url: string) => Response | Promise<Response>): FetchLike {
  return (input) => Promise.resolve(handler(requestUrl(input)))
}

function stubProvisioner(knownNames: readonly string[] = []): Provisioner {
  const units: Unit[] = knownNames.map((name) => ({
    name,
    family: name,
    base: false,
    file: { path: '/usr/bin/' + name, mode: Mode.Executable, bytes: 8, sha256: '0'.repeat(64) },
    links: [],
    receipt: {} as Unit['receipt'],
  }))
  const baseImage = fixture().platform.image
  const image: Image = {
    ...baseImage,
    units,
    urls: {},
  }
  return {
    image,
    record: {
      generation: 'gen-1',
      image: image.id,
      installed: knownNames,
      files: [],
      links: [],
    },
    installed: () => true,
    wait: async () => {},
  } as unknown as Provisioner
}

test('PreviewDemos caches 404 and invalid manifests cleanly after a single fetch per session', async () => {
  const fs = await makeFs()
  const urls: string[] = []
  const demos404 = new PreviewDemos({
    fetchImpl: mockFetchOf((url) => {
      urls.push(url)
      return new Response(null, { status: 404 })
    }),
  })
  const signal = new AbortController().signal

  expect(urls).toEqual([])
  expect(await demos404.resolve(fs, 'wink-gears', signal)).toBeUndefined()
  expect(await demos404.resolve(fs, 'sdl3-gl-studio', signal)).toBeUndefined()
  expect(urls).toEqual([DEMO_MANIFEST_URL])

  const badUrls: string[] = []
  const demosBadJson = new PreviewDemos({
    fetchImpl: mockFetchOf((url) => {
      badUrls.push(url)
      return new Response('{not-json', { status: 200 })
    }),
  })
  expect(await demosBadJson.resolve(fs, 'wink-gears', signal)).toBeUndefined()
  expect(await demosBadJson.resolve(fs, 'wink-gears', signal)).toBeUndefined()
  expect(badUrls).toEqual([DEMO_MANIFEST_URL])
})

test('PreviewDemos verifies SHA-256, installs atomically at 0755, and reuses installed binary', async () => {
  const fs = await makeFs()
  const wasm = fakeWasm(42)
  const sha256 = await digest(wasm)
  const manifest = JSON.stringify({
    schema: DEMO_MANIFEST_SCHEMA,
    commands: [{ name: 'wink-gears', file: 'wink-gears.wasm', bytes: wasm.byteLength, sha256 }],
  })
  const requests: string[] = []
  const demos = new PreviewDemos({
    fetchImpl: mockFetchOf((url) => {
      requests.push(url)
      if (url === DEMO_MANIFEST_URL) return new Response(manifest, { status: 200 })
      if (url === '/demos/wink-gears.wasm') return new Response(wasm, { status: 200 })
      return new Response(null, { status: 404 })
    }),
  })
  const signal = new AbortController().signal

  const first = await demos.resolve(fs, 'wink-gears', signal)
  expect(first).toBe('/home/user/.local/bin/wink-gears')
  expect(requests).toEqual([DEMO_MANIFEST_URL, '/demos/wink-gears.wasm'])

  const entry = await rooted(fs, (root) => stat(root, 'home/user/.local/bin/wink-gears'))
  expect(entry?.kind).toBe(Kind.File)
  expect(entry && entry.mode & Mode.Permissions).toBe(Mode.Executable)
  expect(await readRootFile(fs, 'home/user/.local/bin/wink-gears')).toEqual(wasm)

  // Second launch in the same session reuses cached manifest + installed binary with zero fetches.
  const second = await demos.resolve(fs, 'wink-gears', signal)
  expect(second).toBe('/home/user/.local/bin/wink-gears')
  expect(requests).toEqual([DEMO_MANIFEST_URL, '/demos/wink-gears.wasm'])

  // Unknown commands hit the cached manifest without additional network requests.
  expect(await demos.resolve(fs, 'not-a-demo', signal)).toBeUndefined()
  expect(requests).toEqual([DEMO_MANIFEST_URL, '/demos/wink-gears.wasm'])
})

test('PreviewDemos rejects tampered SHA-256 and oversize payloads without leaving files behind', async () => {
  const fs = await makeFs()
  const wasm = fakeWasm(7)
  const tampered = fakeWasm(8)
  const sha256 = await digest(wasm)
  const manifest = JSON.stringify({
    schema: DEMO_MANIFEST_SCHEMA,
    commands: [
      { name: 'tampered', file: 'tampered.wasm', bytes: wasm.byteLength, sha256 },
      { name: 'oversize', file: 'oversize.wasm', bytes: 16, sha256: 'a'.repeat(64) },
    ],
  })
  const demos = new PreviewDemos({
    maxWasmBytes: 16,
    fetchImpl: mockFetchOf((url) => {
      if (url === DEMO_MANIFEST_URL) return new Response(manifest, { status: 200 })
      if (url === '/demos/tampered.wasm') return new Response(tampered, { status: 200 })
      if (url === '/demos/oversize.wasm') return new Response(new Uint8Array(32), { status: 200 })
      return new Response(null, { status: 404 })
    }),
  })
  const signal = new AbortController().signal

  await expect(demos.resolve(fs, 'tampered', signal)).rejects.toThrow('SHA-256 mismatch')
  await expect(demos.resolve(fs, 'oversize', signal)).rejects.toThrow('exceeded 16 bytes')

  const binEntry = await rooted(fs, (root) => stat(root, 'home/user/.local/bin'))
  expect(binEntry).toBeUndefined()
})

test('lookup never fetches demo manifest for path-qualified commands, PATH hits, or known units', async () => {
  const fs = await makeFs()
  const signal = new AbortController().signal
  await rooted(fs, async (root) => {
    await root.mkdir('usr', { mode: Mode.Executable })
    await root.mkdir('usr/bin', { mode: Mode.Executable })
    await write(root, 'usr/bin/existing', fakeWasm(1), Mode.Executable, signal)
  })
  const demoBytes = fakeWasm(99)
  const demoSha = await digest(demoBytes)
  const manifest = JSON.stringify({
    schema: DEMO_MANIFEST_SCHEMA,
    commands: [
      {
        name: 'sdl3-gl-studio',
        file: 'sdl3-gl-studio.wasm',
        bytes: demoBytes.byteLength,
        sha256: demoSha,
      },
    ],
  })
  const fetched: string[] = []
  const demos = new PreviewDemos({
    fetchImpl: mockFetchOf((url) => {
      fetched.push(url)
      if (url === DEMO_MANIFEST_URL) return new Response(manifest, { status: 200 })
      if (url === '/demos/sdl3-gl-studio.wasm') return new Response(demoBytes, { status: 200 })
      return new Response(null, { status: 404 })
    }),
  })
  const provisioner = stubProvisioner(['grep'])

  // 1. Existing command in PATH -> zero demo fetches.
  expect(
    await lookup(fs, provisioner, 'existing', '/usr/bin:/bin', '/home/user', signal, demos),
  ).toMatchObject({
    path: '/usr/bin/existing',
    systemShell: false,
  })
  // 2. Path-qualified command -> zero demo fetches.
  expect(
    await lookup(fs, provisioner, './sdl3-gl-studio', '/usr/bin:/bin', '/home/user', signal, demos),
  ).toMatchObject({ path: undefined, systemShell: false })
  // 3. Known image unit -> zero demo fetches even if missing from VFS.
  expect(
    await lookup(fs, provisioner, 'grep', '/usr/bin:/bin', '/home/user', signal, demos),
  ).toMatchObject({ path: undefined, systemShell: false })
  // 4. Empty PATH -> zero demo fetches.
  expect(
    await lookup(fs, provisioner, 'sdl3-gl-studio', '', '/home/user', signal, demos),
  ).toMatchObject({ path: undefined, systemShell: false })
  expect(fetched).toEqual([])

  // 5. Bare staged demo name not in PATH or image -> lazily fetched, verified, and installed.
  const resolved = await lookup(
    fs,
    provisioner,
    'sdl3-gl-studio',
    '/usr/bin:/bin',
    '/home/user',
    signal,
    demos,
  )
  expect(resolved).toMatchObject({
    path: '/home/user/.local/bin/sdl3-gl-studio',
    systemShell: false,
  })
  expect(fetched).toEqual([DEMO_MANIFEST_URL, '/demos/sdl3-gl-studio.wasm'])
  const dirEntries = await rooted(fs, (root) => names(root, 'home/user/.local/bin'))
  expect(dirEntries).toEqual(['sdl3-gl-studio'])
})
