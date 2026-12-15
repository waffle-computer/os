import { afterEach, expect, test } from 'bun:test'
import {
  Errno,
  VfsErrnoError,
  type RootedFilesystem,
  type RuntimeFilesystem,
} from '@waffle-os/runtime'
import { createTestFilesystem } from '@waffle-os/runtime/testing/filesystem'
import { Mode, type Image, type Unit } from '../../src/session/catalog'
import {
  DEMO_CACHE_DIR,
  DEMO_MANIFEST_SCHEMA,
  DEMO_MANIFEST_URL,
  demoCacheFileName,
  demoCachePath,
  PreviewDemos,
  type FetchLike,
} from '../../src/session/demos'
import { digest, errno, Kind, names, rooted, stat, write } from '../../src/session/disk'
import { lookup } from '../../src/session/programs'
import type { Provisioner } from '../../src/session/provision'
import { fixture } from './fixture'

const disks: Array<Awaited<ReturnType<typeof createTestFilesystem>>> = []
const DEMO_CACHE_REL = DEMO_CACHE_DIR.slice(1)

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

async function readOpenFile(
  file: Awaited<ReturnType<RootedFilesystem['open']>>,
  size: number,
): Promise<Uint8Array> {
  const buffer = new Uint8Array(size)
  let offset = 0
  while (offset < buffer.length) {
    const count = await file.read(buffer.subarray(offset))
    if (count <= 0) break
    offset += count
  }
  return buffer.subarray(0, offset)
}

async function readRootFile(fs: RuntimeFilesystem, relPath: string): Promise<Uint8Array> {
  return rooted(fs, async (root) => {
    const file = await root.open(relPath, { access: 'read' })
    try {
      const info = await root.stat(relPath, { follow: false })
      return await readOpenFile(file, Number(info.size))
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

function mockFetchOf(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): FetchLike {
  return (input, init) => Promise.resolve(handler(requestUrl(input), init))
}

async function makeDemoFixture(name: string, seed: number) {
  const wasm = fakeWasm(seed)
  const sha256 = await digest(wasm)
  const file = `${name}.wasm`
  const expectedFile = demoCacheFileName({ name, sha256 })
  const expectedAbs = demoCachePath({ name, sha256 })
  const expectedRel = `${DEMO_CACHE_REL}/${expectedFile}`
  const manifest = JSON.stringify({
    schema: DEMO_MANIFEST_SCHEMA,
    commands: [{ name, file, bytes: wasm.byteLength, sha256 }],
  })
  return { wasm, sha256, file, expectedFile, expectedAbs, expectedRel, manifest }
}

function demoFetch(
  manifest: string,
  file: string,
  wasm: Uint8Array<ArrayBuffer>,
  log?: string[],
): FetchLike {
  return mockFetchOf((url) => {
    log?.push(url)
    if (url === DEMO_MANIFEST_URL) return new Response(manifest, { status: 200 })
    if (url === `/demos/${file}`) return new Response(wasm, { status: 200 })
    return new Response(null, { status: 404 })
  })
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function wrapRootMethod<M extends keyof RootedFilesystem>(
  root: RootedFilesystem,
  method: M,
  wrapper: RootedFilesystem[M],
): RootedFilesystem {
  return Object.create(root, {
    [method]: { value: wrapper },
  }) as RootedFilesystem
}

function wrapFsRoots(
  fs: RuntimeFilesystem,
  decorate: (root: RootedFilesystem) => RootedFilesystem,
): RuntimeFilesystem {
  const origRoot = fs.root.bind(fs)
  return Object.create(fs, {
    root: {
      value: async (path: string, options?: Parameters<RuntimeFilesystem['root']>[1]) =>
        decorate(await origRoot(path, options)),
    },
  }) as RuntimeFilesystem
}

interface MkdirRaceState {
  readonly targetPath: string
  injected: boolean
}

function decorateMkdirRaceRoot(root: RootedFilesystem, state: MkdirRaceState): RootedFilesystem {
  const origMkdir = root.mkdir.bind(root)
  const mkdir: RootedFilesystem['mkdir'] = async (target, opts) => {
    if (state.injected || target !== state.targetPath) return origMkdir(target, opts)
    state.injected = true
    await origMkdir(target, opts)
    throw new VfsErrnoError(Errno.EEXIST, 'Directory already exists')
  }
  return wrapRootMethod(root, 'mkdir', mkdir)
}

function wrapFsWithMkdirEexistRace(fs: RuntimeFilesystem, targetPath: string) {
  const state: MkdirRaceState = { targetPath, injected: false }
  const racingFs = wrapFsRoots(fs, (root) => decorateMkdirRaceRoot(root, state))
  return { racingFs, wasInjected: () => state.injected }
}

interface ConcurrentRepairState {
  readonly targetRel: string
  readonly bothAtUnlink: ReturnType<typeof createDeferred<void>>
  readonly firstPublished: ReturnType<typeof createDeferred<void>>
  unlinkCalls: number
  estaleCount: number
}

async function runSecondRepairUnlink(
  origUnlink: RootedFilesystem['unlink'],
  target: string,
  opts: Parameters<RootedFilesystem['unlink']>[1],
  state: ConcurrentRepairState,
): ReturnType<RootedFilesystem['unlink']> {
  try {
    return await origUnlink(target, opts)
  } catch (error) {
    if (errno(error) === Errno.ESTALE) state.estaleCount += 1
    throw error
  }
}

async function runCoordinatedRepairUnlink(
  origUnlink: RootedFilesystem['unlink'],
  target: string,
  opts: Parameters<RootedFilesystem['unlink']>[1],
  state: ConcurrentRepairState,
): ReturnType<RootedFilesystem['unlink']> {
  if (target !== state.targetRel || opts?.ifVersion === undefined) return origUnlink(target, opts)
  state.unlinkCalls += 1
  if (state.unlinkCalls === 1) {
    await state.bothAtUnlink.promise
    return origUnlink(target, opts)
  }
  state.bothAtUnlink.resolve()
  await state.firstPublished.promise
  return runSecondRepairUnlink(origUnlink, target, opts, state)
}

async function runCoordinatedRepairRename(
  origRename: RootedFilesystem['rename'],
  src: string,
  dst: string,
  opts: Parameters<RootedFilesystem['rename']>[2],
  state: ConcurrentRepairState,
): Promise<void> {
  await origRename(src, dst, opts)
  if (dst === state.targetRel) state.firstPublished.resolve()
}

function decorateRepairRaceRoot(
  root: RootedFilesystem,
  state: ConcurrentRepairState,
): RootedFilesystem {
  const origUnlink = root.unlink.bind(root)
  const origRename = root.rename.bind(root)
  return Object.create(root, {
    unlink: {
      value: (target: string, opts?: Parameters<RootedFilesystem['unlink']>[1]) =>
        runCoordinatedRepairUnlink(origUnlink, target, opts, state),
    },
    rename: {
      value: (src: string, dst: string, opts?: Parameters<RootedFilesystem['rename']>[2]) =>
        runCoordinatedRepairRename(origRename, src, dst, opts, state),
    },
  }) as RootedFilesystem
}

function wrapFsWithConcurrentRepairRace(fs: RuntimeFilesystem, targetRel: string) {
  const state: ConcurrentRepairState = {
    targetRel,
    bothAtUnlink: createDeferred<void>(),
    firstPublished: createDeferred<void>(),
    unlinkCalls: 0,
    estaleCount: 0,
  }
  const racingFs = wrapFsRoots(fs, (root) => decorateRepairRaceRoot(root, state))
  return { racingFs, estaleCount: () => state.estaleCount }
}

function createTransientManifestFetch(manifest: string, wasm: Uint8Array<ArrayBuffer>) {
  let attempt = 0
  const fetchImpl = mockFetchOf((url) => {
    if (url === '/demos/wink-gears.wasm') return new Response(wasm, { status: 200 })
    if (url !== DEMO_MANIFEST_URL) return new Response(null, { status: 404 })
    attempt += 1
    if (attempt === 1) return new Response('unavailable', { status: 503 })
    if (attempt === 2) return Promise.reject(new TypeError('offline'))
    return new Response(manifest, { status: 200 })
  })
  return { fetchImpl, attempts: () => attempt }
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

test('PreviewDemos treats invalid UTF-8 manifests as absent without caching a rejection', async () => {
  const fs = await makeFs()
  const signal = new AbortController().signal
  const urls: string[] = []
  const demos = new PreviewDemos({
    fetchImpl: mockFetchOf((url) => {
      urls.push(url)
      return new Response(new Uint8Array([0xff]), { status: 200 })
    }),
  })

  expect(await demos.resolve(fs, 'wink-gears', signal)).toBeUndefined()
  expect(await demos.resolve(fs, 'wink-gears', signal)).toBeUndefined()
  expect(urls).toEqual([DEMO_MANIFEST_URL])
})

test('PreviewDemos installs into content-addressed cache, preserves user ~/.local/bin files, and verifies SHA-256 on reuse', async () => {
  const fs = await makeFs()
  const signal = new AbortController().signal
  const userTool = new TextEncoder().encode('#!/bin/sh\necho user-owned-script\n')
  await rooted(fs, async (root) => {
    await root.mkdir('home/user/.local', { mode: Mode.Executable })
    await root.mkdir('home/user/.local/bin', { mode: Mode.Executable })
    await write(root, 'home/user/.local/bin/wink-gears', userTool, Mode.Executable, signal)
  })

  const { wasm, expectedAbs, expectedRel, file, manifest } = await makeDemoFixture('wink-gears', 42)
  const requests: string[] = []
  const demos = new PreviewDemos({
    fetchImpl: demoFetch(manifest, file, wasm, requests),
  })

  const first = await demos.resolve(fs, 'wink-gears', signal)
  expect(first).toBe(expectedAbs)
  expect(requests).toEqual([DEMO_MANIFEST_URL, '/demos/wink-gears.wasm'])

  // Pre-existing user file in ~/.local/bin must remain completely untouched.
  expect(await readRootFile(fs, 'home/user/.local/bin/wink-gears')).toEqual(userTool)

  const entry = await rooted(fs, (root) => stat(root, expectedRel))
  expect(entry?.kind).toBe(Kind.File)
  expect(entry && entry.mode & Mode.Permissions).toBe(Mode.Executable)
  expect(await readRootFile(fs, expectedRel)).toEqual(wasm)

  // Second launch verifies SHA-256 on disk and reuses cached binary with zero network fetches.
  const second = await demos.resolve(fs, 'wink-gears', signal)
  expect(second).toBe(expectedAbs)
  expect(requests).toEqual([DEMO_MANIFEST_URL, '/demos/wink-gears.wasm'])

  // Tamper with the cached demo file between launches (same byte length, different content).
  const tampered = fakeWasm(99)
  await rooted(fs, async (root) => {
    await root.unlink(expectedRel)
    await write(root, expectedRel, tampered, Mode.Executable, signal)
  })
  expect(await readRootFile(fs, expectedRel)).toEqual(tampered)

  // Next launch detects SHA-256 mismatch, re-fetches verified bytes, and re-stages cleanly.
  const repaired = await demos.resolve(fs, 'wink-gears', signal)
  expect(repaired).toBe(expectedAbs)
  expect(requests).toEqual([DEMO_MANIFEST_URL, '/demos/wink-gears.wasm', '/demos/wink-gears.wasm'])
  expect(await readRootFile(fs, expectedRel)).toEqual(wasm)
  expect(await readRootFile(fs, 'home/user/.local/bin/wink-gears')).toEqual(userTool)

  // Unknown commands hit the cached manifest without additional network requests.
  expect(await demos.resolve(fs, 'not-a-demo', signal)).toBeUndefined()
  expect(requests).toEqual([DEMO_MANIFEST_URL, '/demos/wink-gears.wasm', '/demos/wink-gears.wasm'])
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

  const cacheEntry = await rooted(fs, (root) => stat(root, DEMO_CACHE_REL))
  expect(cacheEntry).toBeUndefined()
})

test('PreviewDemos isolates concurrent cold callers across independent aborts and retries transient 5xx/network failures', async () => {
  const fs = await makeFs()
  const { wasm, expectedAbs, manifest } = await makeDemoFixture('wink-gears', 11)

  // 1. Cancelling caller 1 must not abort shared manifest fetch for caller 2; caller 3 cancels promptly.
  const gate = createDeferred<Response>()
  let manifestFetches = 0
  const demos = new PreviewDemos({
    fetchImpl: mockFetchOf((url, init) => {
      if (url === DEMO_MANIFEST_URL) {
        manifestFetches++
        expect(init?.signal).toBeUndefined()
        return gate.promise
      }
      if (url === '/demos/wink-gears.wasm') return new Response(wasm, { status: 200 })
      return new Response(null, { status: 404 })
    }),
  })

  const ac1 = new AbortController()
  const ac2 = new AbortController()
  const ac3 = new AbortController()
  const p1 = demos.resolve(fs, 'wink-gears', ac1.signal)
  const p2 = demos.resolve(fs, 'wink-gears', ac2.signal)
  const p3 = demos.resolve(fs, 'wink-gears', ac3.signal)

  const p1Error = p1.then(
    () => undefined,
    (error: unknown) => error,
  )
  const p3Error = p3.then(
    () => undefined,
    (error: unknown) => error,
  )
  ac1.abort(new Error('caller-1-cancelled'))
  ac3.abort(new Error('caller-3-cancelled'))
  expect(await p1Error).toMatchObject({ message: 'caller-1-cancelled' })
  expect(await p3Error).toMatchObject({ message: 'caller-3-cancelled' })

  gate.resolve(new Response(manifest, { status: 200 }))
  expect(await p2).toBe(expectedAbs)
  expect(manifestFetches).toBe(1)

  // 2. Transient 503 and network errors clear the in-flight manifest so the next call retries and succeeds.
  const transient = createTransientManifestFetch(manifest, wasm)
  const retryDemos = new PreviewDemos({ fetchImpl: transient.fetchImpl })
  const signal = new AbortController().signal
  expect(await retryDemos.resolve(fs, 'wink-gears', signal)).toBeUndefined()
  expect(await retryDemos.resolve(fs, 'wink-gears', signal)).toBeUndefined()
  expect(await retryDemos.resolve(fs, 'wink-gears', signal)).toBe(expectedAbs)
  expect(transient.attempts()).toBe(3)
})

async function expectConcurrentDemoPublish(
  fs: RuntimeFilesystem,
  racingFs: RuntimeFilesystem,
  demos: PreviewDemos,
  name: string,
  expected: Awaited<ReturnType<typeof makeDemoFixture>>,
  signal: AbortSignal,
): Promise<void> {
  const [a, b] = await Promise.all([
    demos.resolve(racingFs, name, signal),
    demos.resolve(racingFs, name, signal),
  ])
  expect(a).toBe(expected.expectedAbs)
  expect(b).toBe(expected.expectedAbs)
  const dirEntries = await rooted(fs, (root) => names(root, DEMO_CACHE_REL))
  expect(dirEntries).toEqual([expected.expectedFile])
  expect(await readRootFile(fs, expected.expectedRel)).toEqual(expected.wasm)
}

test('PreviewDemos handles concurrent cold mkdir EEXIST and noReplace rename races cleanly', async () => {
  const fs = await makeFs()
  const demo = await makeDemoFixture('wink-gears', 55)

  // Inject a deterministic EEXIST race on mkdir('var/cache/waffle-demos') by creating the directory first then throwing EEXIST once.
  const { racingFs, wasInjected } = wrapFsWithMkdirEexistRace(fs, DEMO_CACHE_REL)
  const demos = new PreviewDemos({
    fetchImpl: demoFetch(demo.manifest, demo.file, demo.wasm),
  })
  const signal = new AbortController().signal

  await expectConcurrentDemoPublish(fs, racingFs, demos, 'wink-gears', demo, signal)
  expect(wasInjected()).toBe(true)
})

test('PreviewDemos handles concurrent repairs of a tampered cache file across ESTALE conditional unlink', async () => {
  const fs = await makeFs()
  const signal = new AbortController().signal
  const demo = await makeDemoFixture('wink-gears', 77)

  // Seed the cache with a tampered entry matching the byte length so both concurrent launches inspect the same stale version.
  const tampered = fakeWasm(88)
  await rooted(fs, async (root) => {
    await root.mkdir('var', { mode: Mode.Executable })
    await root.mkdir('var/cache', { mode: Mode.Executable })
    await root.mkdir(DEMO_CACHE_REL, { mode: Mode.Executable })
    await write(root, demo.expectedRel, tampered, Mode.Executable, signal)
  })

  const { racingFs, estaleCount } = wrapFsWithConcurrentRepairRace(fs, demo.expectedRel)
  const demos = new PreviewDemos({
    fetchImpl: demoFetch(demo.manifest, demo.file, demo.wasm),
  })

  await expectConcurrentDemoPublish(fs, racingFs, demos, 'wink-gears', demo, signal)
  expect(estaleCount()).toBe(1)
})

test('lookup never fetches demo manifest for path-qualified commands, PATH hits, or known units', async () => {
  const fs = await makeFs()
  const signal = new AbortController().signal
  await rooted(fs, async (root) => {
    await root.mkdir('usr', { mode: Mode.Executable })
    await root.mkdir('usr/bin', { mode: Mode.Executable })
    await write(root, 'usr/bin/existing', fakeWasm(1), Mode.Executable, signal)
  })
  const {
    wasm: demoBytes,
    expectedFile,
    expectedAbs,
    file,
    manifest,
  } = await makeDemoFixture('sdl3-gl-studio', 99)
  const fetched: string[] = []
  const demos = new PreviewDemos({
    fetchImpl: demoFetch(manifest, file, demoBytes, fetched),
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
    path: expectedAbs,
    systemShell: false,
  })
  expect(fetched).toEqual([DEMO_MANIFEST_URL, '/demos/sdl3-gl-studio.wasm'])
  const dirEntries = await rooted(fs, (root) => names(root, DEMO_CACHE_REL))
  expect(dirEntries).toEqual([expectedFile])
})
