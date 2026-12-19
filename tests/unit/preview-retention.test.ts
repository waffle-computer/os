import { afterEach, expect, test } from 'bun:test'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import type { preview } from '../../scripts/preview-server.ts'
import { sha256Hex } from '../../scripts/release-pin.ts'
import { parseStageArgs, stagePreview } from '../../scripts/stage-preview.ts'

const scratch: string[] = []
const servers: ReturnType<typeof preview>[] = []
const html = '<!doctype html><head></head>' + ' '.repeat(2048)
const worker = 'self.close();\n'.repeat(200)
const shared = 'font bytes'
const wasm = Buffer.from('\0asm\x01\0\0\0')

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true)
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'waffle-retention-'))
  scratch.push(root)
  const sourceDir = join(root, 'source')
  const assets = join(sourceDir, 'assets')
  mkdirSync(assets, { recursive: true })
  writeFileSync(join(sourceDir, 'index.html'), html)
  writeFileSync(join(assets, 'mono.woff2'), shared)
  writeFileSync(join(assets, 'worker-AAAAAAAA.js'), worker)
  return { root, sourceDir, assets }
}

async function pair() {
  const { root, sourceDir, assets } = setup()
  const a = join(root, 'a')
  const b = join(root, 'b')
  writeFileSync(join(sourceDir, 'notice.txt'), 'old')
  await stagePreview({ sourceDir, target: a })
  writeFileSync(join(a, 'dist/assets/worker-AAAAAAAA.js.gz'), 'stale')
  rmSync(join(assets, 'worker-AAAAAAAA.js'))
  rmSync(join(sourceDir, 'notice.txt'))
  writeFileSync(join(assets, 'style-BBBBBBBB.css'), 'body{}')
  await stagePreview({ sourceDir, target: b, previous: a })
  return { root, sourceDir, assets, a, b }
}

function text(file: string) {
  return readFileSync(file, 'utf8')
}

async function serve(stage: string) {
  const module = (await import(join(stage, 'server.ts'))) as { preview: typeof preview }
  const server = module.preview(join(stage, 'dist'), 0)
  servers.push(server)
  return server.url
}

test('A survives B, a server restage and a demo restage, then expires at C', async () => {
  const { root, sourceDir, assets, b } = await pair()
  const again = join(root, 'again')
  const demosDir = join(root, 'demos')
  const withDemo = join(root, 'with-demo')
  const c = join(root, 'c')
  writeFileSync(join(b, 'server.ts'), 'throw new Error("old server")')
  await stagePreview({ target: again, previous: b, sourceDir })
  mkdirSync(demosDir)
  writeFileSync(join(demosDir, 'demo.wasm'), wasm)
  await stagePreview({ target: withDemo, previous: again, sourceDir, demosDir })
  expect(text(join(withDemo, 'dist/index.html'))).toBe(text(join(b, 'dist/index.html')))
  expect(readdirSync(join(withDemo, 'dist'))).not.toContain('notice.txt')
  const retained = join(withDemo, 'dist/assets/worker-AAAAAAAA.js')
  expect(brotliDecompressSync(readFileSync(retained + '.br')).toString()).toBe(worker)
  expect(gunzipSync(readFileSync(retained + '.gz')).toString()).toBe(worker)
  const url = await serve(withDemo)
  const response = await fetch(new URL('/assets/worker-AAAAAAAA.js', url))
  expect(response.headers.get('Cache-Control')).toContain('immutable')
  expect(await response.text()).toBe(worker)

  rmSync(join(assets, 'style-BBBBBBBB.css'))
  writeFileSync(join(assets, 'app-CCCCCCCC.wasm'), wasm)
  const manifest = await stagePreview({
    target: c,
    previous: withDemo,
    sourceDir,
    demosDir: join(withDemo, 'dist/demos'),
  })
  expect(manifest?.commands[0]?.sha256).toBe(sha256Hex(wasm))
  expect(readdirSync(join(c, 'dist/assets')).toSorted()).toEqual([
    'app-CCCCCCCC.wasm',
    'mono.woff2',
    'style-BBBBBBBB.css',
  ])
})

test('collisions with shared and retiring assets both fail', async () => {
  const { root, sourceDir, assets, b } = await pair()
  for (const file of ['worker-AAAAAAAA.js', 'mono.woff2']) {
    writeFileSync(join(assets, file), 'changed')
    await expect(
      stagePreview({ target: join(root, 'next'), sourceDir, previous: b }),
    ).rejects.toThrow('Immutable asset changed')
    rmSync(join(assets, file))
  }
})

test('reconstruct the stamped inventory from all originals before trusting a previous stage', async () => {
  const { root, sourceDir, b } = await pair()
  const manifest = join(b, 'preview.json')
  const index = join(b, 'dist/index.html')
  const saved = text(manifest)
  const stamped = text(index)
  const invalid = async () => {
    const target = join(root, 'invalid')
    await expect(stagePreview({ target, sourceDir, previous: b })).rejects.toThrow()
    expect(readdirSync(target)).toEqual([])
  }
  const data = JSON.parse(saved)
  for (const content of [
    '{}',
    saved.replace('mono.woff2', '../mono.woff2'),
    JSON.stringify({ ...data, current: data.current.slice(1) }) + '\n',
    JSON.stringify({ ...data, previous: data.previous.concat(data.current) }) + '\n',
  ]) {
    writeFileSync(manifest, content)
    await invalid()
  }
  rmSync(manifest)
  await invalid()
  writeFileSync(manifest, saved)
  truncateSync(manifest, 1024 * 1024 + 1)
  await invalid()
  writeFileSync(manifest, saved)
  for (const content of [
    html,
    stamped + stamped,
    stamped + '!',
    stamped.replace(data.id, '0'.repeat(64)),
  ]) {
    writeFileSync(index, content)
    await invalid()
  }
  writeFileSync(index, stamped)
  const old = join(b, 'dist/assets/worker-AAAAAAAA.js')
  const unexpected = join(b, 'dist/assets/unexpected.js')
  writeFileSync(unexpected, 'unlisted')
  await invalid()
  rmSync(unexpected)
  writeFileSync(old, 'altered')
  await invalid()
  rmSync(old)
  await invalid()
  symlinkSync(join(sourceDir, 'index.html'), old)
  await invalid()
})

test('reject links, precompressed inputs, noncanonical names and oversized originals', async () => {
  const { root, sourceDir, assets } = setup()
  const stage = () => stagePreview({ sourceDir, target: join(root, 'out') })
  for (const name of ['app.js.br', 'file.gz', '%2e.js', 'app?.js', 'a\\b.js']) {
    writeFileSync(join(assets, name), 'x')
    await expect(stage()).rejects.toThrow()
    rmSync(join(assets, name))
  }
  const extra = join(assets, 'extra.js')
  linkSync(join(assets, 'mono.woff2'), extra)
  await expect(stage()).rejects.toThrow()
  rmSync(extra)
  symlinkSync(root, extra)
  await expect(stage()).rejects.toThrow()
  rmSync(extra)
  writeFileSync(extra, '')
  truncateSync(extra, 256 * 1024 * 1024 + 1)
  await expect(stage()).rejects.toThrow('limits')
})

test('the first update requires an explicit matching list of original asset hashes', async () => {
  const { root, sourceDir } = setup()
  const previous = join(root, 'old')
  const target = join(root, 'new')
  const list = join(root, 'first.sha256')
  const args = [target, '--previous', previous, '--bootstrap-inventory', list]
  expect(() => parseStageArgs(args.concat('--previous', root))).toThrow()
  mkdirSync(join(previous, 'dist/assets'), { recursive: true })
  writeFileSync(join(previous, 'dist/index.html'), html)
  writeFileSync(join(previous, 'dist/assets/a.js'), worker)
  const stage = () => stagePreview({ ...parseStageArgs(args), sourceDir })
  await expect(stagePreview({ sourceDir, target, previous })).rejects.toThrow()
  writeFileSync(list, '')
  await expect(stage()).rejects.toThrow()
  writeFileSync(list, sha256Hex(worker) + '  assets/a.js\n')
  await stage()
  expect(text(join(target, 'dist/assets/a.js'))).toBe(worker)
  rmSync(join(target, 'preview.json'))
  const sums = [
    [worker, 'a.js'],
    [shared, 'mono.woff2'],
    [worker, 'worker-AAAAAAAA.js'],
  ] as const
  writeFileSync(list, sums.map(([bytes, file]) => `${sha256Hex(bytes)}  assets/${file}\n`).join(''))
  await expect(
    stagePreview({
      target: join(root, 'again'),
      sourceDir,
      previous: target,
      bootstrapInventory: list,
    }),
  ).rejects.toThrow('Invalid clean index')
})

test('the first inventory must also account for the previous demo manifest', async () => {
  const { root, sourceDir } = setup()
  const previous = join(root, 'old')
  const input = join(root, 'demos')
  mkdirSync(input)
  writeFileSync(join(input, 'demo.wasm'), wasm)
  await stagePreview({ target: previous, sourceDir, demosDir: input })
  rmSync(join(previous, 'preview.json'))
  writeFileSync(join(previous, 'dist/index.html'), html)
  const demosDir = join(previous, 'dist/demos')
  const bootstrapInventory = join(root, 'first.sha256')
  const stage = () =>
    stagePreview({ target: join(root, 'next'), sourceDir, previous, bootstrapInventory, demosDir })
  const assets = `${sha256Hex(shared)}  assets/mono.woff2\n${sha256Hex(worker)}  assets/worker-AAAAAAAA.js\n`
  writeFileSync(bootstrapInventory, assets)
  await expect(stage()).rejects.toThrow('Invalid bootstrap inventory')
  const digest = sha256Hex(text(join(demosDir, 'manifest.json')))
  writeFileSync(bootstrapInventory, assets + `${digest}  demos/manifest.json\n`)
  expect((await stage())?.commands[0]?.sha256).toBe(sha256Hex(wasm))

  rmSync(demosDir, { recursive: true })
  const options = { sourceDir, previous, bootstrapInventory, target: join(root, 'replacement') }
  await expect(stagePreview(options)).rejects.toThrow('Invalid bootstrap inventory')
  const replace = () => stagePreview({ ...options, demosDir: input, replaceDemos: true })
  const font = join(previous, 'dist/assets/mono.woff2')
  writeFileSync(font, 'changed')
  await expect(replace()).rejects.toThrow('Invalid bootstrap inventory')
  writeFileSync(font, shared)
  expect((await replace())?.commands[0]?.sha256).toBe(sha256Hex(wasm))
})

test('previous demos require explicit preservation or replacement and intact bytes and manifest', async () => {
  const { root, sourceDir } = setup()
  const previous = join(root, 'previous')
  const input = join(root, 'inputs')
  mkdirSync(input)
  writeFileSync(join(input, 'demo.wasm'), wasm)
  await stagePreview({ target: previous, sourceDir, demosDir: input })
  const demosDir = join(previous, 'dist/demos')
  const stage = (name: string, dir?: string, replaceDemos?: boolean) =>
    stagePreview({ target: join(root, name), sourceDir, previous, demosDir: dir, replaceDemos })
  await expect(stage('omit')).rejects.toThrow('--demos')
  await expect(stage('other', input)).rejects.toThrow('--replace-demos')
  writeFileSync(join(demosDir, 'demo.wasm'), Buffer.from('\0asm\x02\0\0\0'))
  await expect(stage('altered', demosDir)).rejects.toThrow('manifest')
  writeFileSync(join(demosDir, 'demo.wasm'), wasm)
  rmSync(join(demosDir, 'manifest.json'))
  await expect(stage('missing', demosDir)).rejects.toThrow()
  rmSync(demosDir, { recursive: true })
  await expect(stage('missing-directory')).rejects.toThrow()
  const replaced = await stage('replace', input, true)
  expect(replaced?.commands[0]?.sha256).toBe(sha256Hex(wasm))
})

test('equal-size, equal-mtime documents revalidate by build and representation on both aliases', async () => {
  const { a, b } = await pair()
  const first = join(a, 'dist/index.html')
  const second = join(b, 'dist/index.html')
  for (const file of [first, second]) utimesSync(file, 1000, 1000)
  expect(text(first).length).toBe(text(second).length)
  const old = await serve(a)
  const current = await serve(b)
  const tags = new Set<string>()
  for (const encoding of ['identity', 'br', 'gzip']) {
    const headers = { 'Accept-Encoding': encoding }
    const stale = (await fetch(old, { headers })).headers.get('ETag')!
    const fresh = await fetch(new URL('/index.html', current), {
      headers: { ...headers, 'If-None-Match': stale },
    })
    expect(fresh.status).toBe(200)
    expect(fresh.headers.get('Cache-Control')).toBe('no-cache')
    expect(fresh.headers.get('Vary')).toBe('Accept-Encoding')
    expect(await fresh.text()).toBe(text(second))
    const tag = fresh.headers.get('ETag')!
    tags.add(tag)
    const unchanged = await fetch(current, {
      method: 'HEAD',
      headers: { ...headers, 'If-None-Match': tag },
    })
    expect(unchanged.status).toBe(304)
  }
  expect(tags.size).toBe(3)
})

test('only a missing canonical asset gets the serving build ID', async () => {
  const { b } = await pair()
  const url = await serve(b)
  expect((await fetch(new URL('/preview.json', url))).status).toBe(404)
  const id = JSON.parse(text(join(b, 'preview.json'))).id
  expect(text(join(b, 'dist/index.html'))).toContain(`<meta name="waffle-build" content="${id}">`)
  for (const method of ['HEAD', 'GET']) {
    const miss = await fetch(new URL('/assets/lazy-XXXXXXXX.js', url), { method })
    expect(miss.status).toBe(404)
    expect(miss.headers.get('Cache-Control')).toBe('no-store')
    expect(miss.headers.get('X-Waffle-Build')).toBe(id)
    expect(miss.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp')
    expect(await miss.text()).toBe('')
  }
  const assets = join(b, 'dist/assets')
  symlinkSync('absent', join(assets, 'link.js'))
  symlinkSync('loop.js', join(assets, 'loop.js'))
  symlinkSync(b, join(assets, 'outside'))
  for (const path of [
    '/preview.json',
    '/assets/',
    '/assets/link.js',
    '/assets/outside/missing.js',
    '/assets/%zz',
    '/assets/..%2fmissing',
    '/assets//missing.js',
    '/assets/%6dissing.js',
    '/assets/missing.js?x',
    '/assets/missing.js.br',
    '/assets/mono.woff2',
    '/demos/missing.wasm',
  ]) {
    const response = await fetch(new URL(path, url))
    expect(response.headers.get('X-Waffle-Build')).toBeNull()
  }
  const failed = await fetch(new URL('/assets/loop.js', url))
  expect(failed.status).toBe(500)
  expect(failed.headers.get('X-Waffle-Build')).toBeNull()
  const refused = await fetch(new URL('/assets/lazy-XXXXXXXX.js', url), { method: 'POST' })
  expect(refused.status).toBe(405)
  expect(refused.headers.get('X-Waffle-Build')).toBeNull()
})
