import { afterEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256Hex } from '../../scripts/release-pin.ts'
import {
  DEMO_MANIFEST_SCHEMA,
  DEMO_MAX_BYTES,
  parseStageArgs,
  stagePreview,
  type StagedDemoManifest,
} from '../../scripts/stage-preview.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function createFakeDist(base: string) {
  const distDir = join(base, 'dist')
  const serverScript = join(base, 'preview-server.ts')
  await mkdir(join(distDir, 'assets'), { recursive: true })
  await writeFile(join(distDir, 'index.html'), '<!doctype html>')
  await writeFile(join(distDir, 'assets', 'app.js'), 'export {}')
  await writeFile(serverScript, 'export const ok = true\n')
  return { distDir, serverScript }
}

function fakeWasm(seed: number) {
  return Uint8Array.of(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, seed)
}

test('parseStageArgs accepts single target and optional --demos flag', () => {
  expect(parseStageArgs(['/tmp/out'])).toEqual({ target: '/tmp/out', demosDir: undefined })
  expect(parseStageArgs(['/tmp/out', '--demos', '/tmp/demos'])).toEqual({
    target: '/tmp/out',
    demosDir: '/tmp/demos',
  })
  expect(parseStageArgs(['--demos', '/tmp/demos', '/tmp/out'])).toEqual({
    target: '/tmp/out',
    demosDir: '/tmp/demos',
  })
  expect(() => parseStageArgs([])).toThrow('Usage:')
  expect(() => parseStageArgs(['/tmp/out', '--demos'])).toThrow('Usage:')
  expect(() => parseStageArgs(['/tmp/out', '--unknown'])).toThrow('Usage:')
  expect(() => parseStageArgs(['/tmp/a', '/tmp/b'])).toThrow('Usage:')
})

test('stagePreview without --demos preserves existing staging layout without demos/', async () => {
  const work = await makeTempDir('waffle-stage-plain-')
  const { distDir, serverScript } = await createFakeDist(work)
  const target = join(work, 'staged')

  const manifest = await stagePreview({ target, sourceDir: distDir, serverScript })
  expect(manifest).toBeUndefined()
  expect(await readFile(join(target, 'server.ts'), 'utf8')).toBe('export const ok = true\n')
  const distEntries = (await readdir(join(target, 'dist'))).toSorted()
  expect(distEntries).toEqual(['assets', 'index.html'])

  await expect(stagePreview({ target, sourceDir: distDir, serverScript })).rejects.toThrow(
    'Choose an empty preview directory.',
  )
})

test('stagePreview with --demos stages valid wasm binaries and writes sorted SHA-256 manifest', async () => {
  const work = await makeTempDir('waffle-stage-demos-')
  const { distDir, serverScript } = await createFakeDist(work)
  const demosDir = join(work, 'demos')
  const target = join(work, 'staged')
  await mkdir(demosDir, { recursive: true })

  const gears = fakeWasm(1)
  const studio = fakeWasm(2)
  const scene = fakeWasm(3)
  await writeFile(join(demosDir, 'wink-gears.wasm'), gears)
  await writeFile(join(demosDir, 'sdl3-gl-studio.wasm'), studio)
  await writeFile(join(demosDir, 'wink-gl33-scene.wasm'), scene)
  // Non-.wasm build artifacts in the same directory must be ignored cleanly.
  await writeFile(join(demosDir, 'sdl3-gl-studio.o'), 'object-file')
  await writeFile(join(demosDir, 'README.txt'), 'not a wasm binary')

  const manifest = await stagePreview({
    target,
    demosDir,
    sourceDir: distDir,
    serverScript,
  })
  const expected: StagedDemoManifest = {
    schema: DEMO_MANIFEST_SCHEMA,
    commands: [
      {
        name: 'sdl3-gl-studio',
        file: 'sdl3-gl-studio.wasm',
        bytes: studio.byteLength,
        sha256: sha256Hex(studio),
      },
      {
        name: 'wink-gears',
        file: 'wink-gears.wasm',
        bytes: gears.byteLength,
        sha256: sha256Hex(gears),
      },
      {
        name: 'wink-gl33-scene',
        file: 'wink-gl33-scene.wasm',
        bytes: scene.byteLength,
        sha256: sha256Hex(scene),
      },
    ],
  }
  expect(manifest).toEqual(expected)

  const stagedFiles = (await readdir(join(target, 'dist', 'demos'))).toSorted()
  expect(stagedFiles).toEqual([
    'manifest.json',
    'sdl3-gl-studio.wasm',
    'wink-gears.wasm',
    'wink-gl33-scene.wasm',
  ])
  const diskManifest = JSON.parse(
    await readFile(join(target, 'dist', 'demos', 'manifest.json'), 'utf8'),
  ) as StagedDemoManifest
  expect(diskManifest).toEqual(expected)
  expect(new Uint8Array(await readFile(join(target, 'dist', 'demos', 'wink-gears.wasm')))).toEqual(
    gears,
  )
})

test('stagePreview rejects non-wasm binaries, non-file .wasm entries, empty demo dirs, and oversized binaries or manifests', async () => {
  const work = await makeTempDir('waffle-stage-reject-')
  const { distDir, serverScript } = await createFakeDist(work)

  const badMagicDir = join(work, 'bad-magic')
  await mkdir(badMagicDir, { recursive: true })
  await writeFile(join(badMagicDir, 'fake.wasm'), 'not-a-wasm-binary')
  await expect(
    stagePreview({
      target: join(work, 'out-magic'),
      demosDir: badMagicDir,
      sourceDir: distDir,
      serverScript,
    }),
  ).rejects.toThrow('not a WebAssembly binary')

  const dirEntry = join(work, 'dir-entry')
  await mkdir(join(dirEntry, 'folder.wasm'), { recursive: true })
  await expect(
    stagePreview({
      target: join(work, 'out-dir'),
      demosDir: dirEntry,
      sourceDir: distDir,
      serverScript,
    }),
  ).rejects.toThrow('not a regular file')

  const noWasmDir = join(work, 'no-wasm')
  await mkdir(noWasmDir, { recursive: true })
  await writeFile(join(noWasmDir, 'notes.txt'), 'plain text')
  await expect(
    stagePreview({
      target: join(work, 'out-empty'),
      demosDir: noWasmDir,
      sourceDir: distDir,
      serverScript,
    }),
  ).rejects.toThrow('No .wasm demo files')

  // Oversized .wasm binary (> DEMO_MAX_BYTES) rejected via stat().size before reading into memory.
  const oversizeWasmDir = join(work, 'oversize-wasm')
  await mkdir(oversizeWasmDir, { recursive: true })
  const hugeWasm = join(oversizeWasmDir, 'huge.wasm')
  await writeFile(hugeWasm, fakeWasm(1))
  await truncate(hugeWasm, DEMO_MAX_BYTES + 1)
  await expect(
    stagePreview({
      target: join(work, 'out-oversize-wasm'),
      demosDir: oversizeWasmDir,
      sourceDir: distDir,
      serverScript,
    }),
  ).rejects.toThrow(`exceeds ${DEMO_MAX_BYTES} bytes`)

  // Oversized serialized manifest rejected before writing manifest.json.
  const oversizeManifestDir = join(work, 'oversize-manifest')
  await mkdir(oversizeManifestDir, { recursive: true })
  await writeFile(join(oversizeManifestDir, 'wink-gears.wasm'), fakeWasm(2))
  const outManifest = join(work, 'out-oversize-manifest')
  await expect(
    stagePreview({
      target: outManifest,
      demosDir: oversizeManifestDir,
      sourceDir: distDir,
      serverScript,
      maxManifestBytes: 64,
    }),
  ).rejects.toThrow('Demo manifest exceeds 64 bytes')
  const outDistEntries = (await readdir(join(outManifest, 'dist'))).toSorted()
  expect(outDistEntries).toEqual(['assets', 'index.html'])
})
