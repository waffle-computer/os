import { afterEach, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { preview } from '../../scripts/preview-server.ts'
import { sha256Hex } from '../../scripts/release-pin.ts'
import { parseStageArgs, stagePreview } from '../../scripts/stage-preview.ts'
import { expectNoClear } from './fixtures/storage-responses'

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
  await writeFile(join(distDir, 'index.html'), '<!doctype html><head></head>')
  await writeFile(join(distDir, 'assets', 'app.js'), 'export {}')
  await writeFile(serverScript, 'export const ok = true\n')
  return { distDir, serverScript }
}

test('preview staging accepts one target and only the inventory options', () => {
  expect(parseStageArgs(['/tmp/out'])).toEqual({ target: '/tmp/out' })
  expect(parseStageArgs(['--previous', '/tmp/old', '/tmp/out'])).toEqual({
    target: '/tmp/out',
    previous: '/tmp/old',
  })
  expect(() => parseStageArgs([])).toThrow('Usage:')
  expect(() => parseStageArgs(['/tmp/out', '--demos', '/tmp/demo'])).toThrow('Usage:')
  expect(() => parseStageArgs(['/tmp/out', '--replace-demos'])).toThrow('Usage:')
  expect(() => parseStageArgs(['/tmp/out', '--previous'])).toThrow('Usage:')
  expect(() => parseStageArgs(['/tmp/out', '--unknown'])).toThrow('Usage:')
  expect(() => parseStageArgs(['/tmp/a', '/tmp/b'])).toThrow('Usage:')
})

test('the stage contains the site, server and two-build inventory', async () => {
  const work = await makeTempDir('waffle-stage-plain-')
  const { distDir, serverScript } = await createFakeDist(work)
  const target = join(work, 'staged')

  await stagePreview({ target, sourceDir: distDir, serverScript })
  const inventory = JSON.parse(await readFile(join(target, 'preview.json'), 'utf8'))
  expect(Object.keys(inventory)).toEqual(['id', 'current', 'previous'])
  expect(inventory.previous).toEqual([])
  expect(await import(join(target, 'server.ts'))).toMatchObject({ ok: true })
  const distEntries = (await readdir(join(target, 'dist'))).toSorted()
  expect(distEntries).toEqual(['assets', 'index.html'])

  await expect(stagePreview({ target, sourceDir: distDir, serverScript })).rejects.toThrow(
    'Choose an empty preview directory.',
  )
})

test('the standalone staged server refuses old requests to clear site data', async () => {
  const work = await makeTempDir('waffle-stage-server-')
  const { distDir } = await createFakeDist(work)
  const target = join(work, 'staged')
  await stagePreview({ target, sourceDir: distDir })
  const staged = (await import(join(target, 'server.ts'))) as { preview: typeof preview }
  const server = staged.preview(join(target, 'dist'), 0)
  try {
    await expectNoClear(server.url, 405)
    for (const path of ['/demos/manifest.json', '/demos/gears.wasm', '/desktop/index.html']) {
      const response = await fetch(new URL(path, server.url))
      expect(response.status).toBe(404)
    }
  } finally {
    await server.stop(true)
  }
})

test.each(['demos', 'desktop', 'desktop-preview', 'tests'])(
  'refuses %s in the production build or retained stage',
  async (directory) => {
    const work = await makeTempDir('waffle-stage-clean-')
    const { distDir: sourceDir, serverScript } = await createFakeDist(work)
    const previous = join(work, 'previous')
    await stagePreview({ target: previous, sourceDir, serverScript })
    const target = join(work, 'target')
    const stage = () => stagePreview({ target, previous, sourceDir, serverScript })
    const extra = join(previous, 'dist', directory)
    await mkdir(extra)
    await writeFile(join(extra, 'manifest.json'), '{}')
    await expect(stage()).rejects.toThrow('Expected a clean build')
    await rm(extra, { recursive: true })
    await mkdir(join(sourceDir, directory))
    await expect(stage()).rejects.toThrow('Expected a clean build')
    expect(await readdir(target)).toEqual([])
  },
)

test('compressed assets decode to their original bytes and match the inventory', async () => {
  const work = await makeTempDir('waffle-stage-compress-')
  const { distDir, serverScript } = await createFakeDist(work)
  const target = join(work, 'staged')

  const bundleJs = new TextEncoder().encode(
    'export function render(frame) { return frame * 2 }\n'.repeat(120),
  )
  const fontBytes = new Uint8Array(4096).fill(0x57)
  const incompressible = new Uint8Array(randomBytes(2048))
  const bridge = new Uint8Array(await readFile('node_modules/ghostty-webgpu/bridge.wasm'))

  await writeFile(join(distDir, 'assets', 'bundle.js'), bundleJs)
  await writeFile(join(distDir, 'assets', 'mono.woff2'), fontBytes)
  await writeFile(join(distDir, 'assets', 'random.txt'), incompressible)
  await writeFile(join(distDir, 'assets', 'bridge.wasm'), bridge)
  await stagePreview({ target, sourceDir: distDir, serverScript })
  const inventory = JSON.parse(await readFile(join(target, 'preview.json'), 'utf8'))
  const original = { path: 'assets/bridge.wasm', bytes: bridge.length, sha256: sha256Hex(bridge) }
  expect(inventory.current).toContainEqual(original)

  const assetEntries = (await readdir(join(target, 'dist', 'assets'))).toSorted()
  expect(assetEntries).toContain('bundle.js.br')
  expect(assetEntries).toContain('bundle.js.gz')
  expect(assetEntries).not.toContain('mono.woff2.br')
  expect(assetEntries).not.toContain('mono.woff2.gz')
  expect(assetEntries).not.toContain('random.txt.br')
  expect(assetEntries).not.toContain('random.txt.gz')

  expect(assetEntries).toContain('bridge.wasm.br')
  expect(assetEntries).toContain('bridge.wasm.gz')

  const jsBr = await readFile(join(target, 'dist', 'assets', 'bundle.js.br'))
  const jsGz = await readFile(join(target, 'dist', 'assets', 'bundle.js.gz'))
  expect(jsBr.byteLength).toBeLessThan(bundleJs.byteLength)
  expect(jsGz.byteLength).toBeLessThan(bundleJs.byteLength)
  expect(new Uint8Array(brotliDecompressSync(jsBr))).toEqual(bundleJs)
  expect(new Uint8Array(gunzipSync(jsGz))).toEqual(bundleJs)

  const wasmBr = await readFile(join(target, 'dist', 'assets', 'bridge.wasm.br'))
  const wasmGz = await readFile(join(target, 'dist', 'assets', 'bridge.wasm.gz'))
  expect(wasmBr.byteLength).toBeLessThan(bridge.byteLength)
  expect(wasmGz.byteLength).toBeLessThan(bridge.byteLength)
  expect(new Uint8Array(brotliDecompressSync(wasmBr))).toEqual(bridge)
  expect(new Uint8Array(gunzipSync(wasmGz))).toEqual(bridge)

  const srv = preview(join(target, 'dist'), 0)
  try {
    const res = await fetch(new URL(original.path, srv.url), {
      headers: { 'Accept-Encoding': 'br, gzip' },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Encoding')).toBe('br')
    expect(res.headers.get('Content-Type')?.split(';')[0]).toBe('application/wasm')
    expect(res.headers.get('Vary')).toBe('Accept-Encoding')
    const decoded = new Uint8Array(await res.arrayBuffer())
    expect(decoded.byteLength).toBe(original.bytes)
    expect(sha256Hex(decoded)).toBe(original.sha256)
  } finally {
    await srv.stop(true)
  }
})
