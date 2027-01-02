import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib'
import {
  negotiateEncodings,
  preview,
  previewOptions,
  PREVIEW_IDLE_TIMEOUT_SECONDS,
} from '../../scripts/preview-server'

const files = {
  'index.html': 'text/html',
  'assets/worker.js': 'text/javascript',
  'site.css': 'text/css',
  'cat.wasm': 'application/wasm',
  'mono.woff2': 'font/woff2',
  'notices/notice.txt': 'text/plain',
  'logo.svg': 'image/svg+xml',
}
const WASM_PAYLOAD = new TextEncoder().encode(
  '\0asm\x01\0\0\0' + 'waffle-compressed-payload-'.repeat(120),
)
const WASM_BR = brotliCompressSync(WASM_PAYLOAD)
const WASM_GZ = gzipSync(WASM_PAYLOAD)
const GZIP_ONLY_JS = 'export const value = "' + 'abc123'.repeat(300) + '"\n'
const GZIP_ONLY_GZ = gzipSync(GZIP_ONLY_JS)

const dir = await mkdtemp(join(tmpdir(), 'waffle-preview-'))
const root = join(dir, 'dist')
let server: ReturnType<typeof preview>

beforeAll(async () => {
  await mkdir(join(root, 'assets'), { recursive: true })
  await mkdir(join(root, 'notices'))
  for (const name of Object.keys(files)) await writeFile(join(root, name), name)
  await writeFile(join(root, 'app.wasm'), WASM_PAYLOAD)
  await writeFile(join(root, 'app.wasm.br'), WASM_BR)
  await writeFile(join(root, 'app.wasm.gz'), WASM_GZ)
  await writeFile(join(root, 'assets/gz-only.js'), GZIP_ONLY_JS)
  await writeFile(join(root, 'assets/gz-only.js.gz'), GZIP_ONLY_GZ)
  await writeFile(join(dir, 'dist-private'), 'outside')
  await symlink('../dist-private', join(root, 'escape'))
  await writeFile(join(root, 'escape-br.wasm'), WASM_PAYLOAD)
  await symlink('../dist-private', join(root, 'escape-br.wasm.br'))
  await writeFile(join(root, 'escape-gz.wasm'), WASM_PAYLOAD)
  await symlink('../dist-private', join(root, 'escape-gz.wasm.gz'))
  server = preview(root, 0)
})

afterAll(async () => {
  await server?.stop(true)
  await rm(dir, { recursive: true })
})

test('a composed preview serves its own route and keeps isolated files on the same port', async () => {
  const files = previewOptions(root, 0)
  const site = Bun.serve({
    ...files,
    fetch(request) {
      if (new URL(request.url).pathname === '/health') return new Response('ready')
      return files.fetch(request)
    },
  })
  try {
    const health = await fetch(new URL('/health', site.url))
    expect(await health.text()).toBe('ready')
    const asset = await fetch(new URL('/assets/worker.js', site.url))
    expect(asset.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp')
    expect(await asset.text()).toBe('assets/worker.js')
    expect((await fetch(new URL('/escape', site.url))).status).toBe(404)
  } finally {
    await site.stop(true)
  }
})

interface RawFetchInit extends RequestInit {
  decompress?: boolean
}

async function request(path: string, init?: RawFetchInit) {
  const response = await fetch(new URL(path, server.url), init)
  expect(response.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin')
  expect(response.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp')
  expect(response.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin')
  return response
}

function rawHttpRequest(
  path: string,
  method = 'GET',
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Uint8Array }> {
  return new Promise((resolve, reject) => {
    const target = new URL(path, server.url)
    const req = http.request(
      {
        hostname: target.hostname,
        port: Number(target.port),
        path: target.pathname + target.search,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: new Uint8Array(Buffer.concat(chunks)),
          })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

test('the staged site isolates documents, workers, fonts and guest payloads', async () => {
  for (const [file, type] of Object.entries(files)) {
    const path = file === 'index.html' ? '/' : file
    const response = await request(path)
    expect(response.status).toBe(200)
    const hashed = file.startsWith('assets/')
    const cache = hashed ? 'public, max-age=31536000, immutable' : 'no-cache'
    expect(response.headers.get('Cache-Control')).toBe(cache)
    expect(response.headers.get('Content-Type')?.split(';')[0]).toBe(type)
    expect(response.headers.get('Content-Encoding')).toBeNull()
    expect(response.headers.get('Vary')).toBe(file === 'mono.woff2' ? null : 'Accept-Encoding')
    expect(await response.text()).toBe(file)
    const headers = { 'If-None-Match': response.headers.get('ETag')! }
    const fresh = await request(path, { headers })
    expect(fresh.status).toBe(304)
    expect(fresh.headers.get('Cache-Control')).toBe(cache)
  }
  expect(await (await request('/', { method: 'HEAD' })).text()).toBe('')
})

test('negotiateEncodings respects q-values, q=0 exclusions, wildcards, and br > gzip preference', () => {
  expect(negotiateEncodings(null)).toEqual([])
  expect(negotiateEncodings('')).toEqual([])
  expect(negotiateEncodings('identity')).toEqual([])
  expect(negotiateEncodings('gzip, deflate, br')).toEqual(['br', 'gzip'])
  expect(negotiateEncodings('br;q=0, gzip')).toEqual(['gzip'])
  expect(negotiateEncodings('br;q=0, *')).toEqual(['gzip'])
  expect(negotiateEncodings('*')).toEqual(['br', 'gzip'])
  expect(negotiateEncodings('*;q=0')).toEqual([])
  expect(negotiateEncodings('gzip;q=1.0, br;q=0.5')).toEqual(['gzip', 'br'])
  expect(negotiateEncodings('br;q=0.8, x-gzip;q=0.8')).toEqual(['br', 'gzip'])
})

test('serves pre-compressed br and gzip sidecars with accurate headers, Vary, HEAD, and encoding-scoped ETags', async () => {
  // br preferred over gzip when both are accepted
  const brRes = await request('/app.wasm', {
    headers: { 'Accept-Encoding': 'gzip, deflate, br' },
    decompress: false,
  })
  expect(brRes.status).toBe(200)
  expect(brRes.headers.get('Content-Type')?.split(';')[0]).toBe('application/wasm')
  expect(brRes.headers.get('Content-Encoding')).toBe('br')
  expect(brRes.headers.get('Content-Length')).toBe(String(WASM_BR.byteLength))
  expect(brRes.headers.get('Vary')).toBe('Accept-Encoding')
  const brEtag = brRes.headers.get('ETag')!
  expect(brEtag).toEndWith('-br"')
  const brBody = new Uint8Array(await brRes.arrayBuffer())
  expect(brBody).toEqual(new Uint8Array(WASM_BR))
  expect(new Uint8Array(brotliDecompressSync(brBody))).toEqual(WASM_PAYLOAD)

  // br;q=0 excludes br and selects gzip
  const gzRes = await request('/app.wasm', {
    headers: { 'Accept-Encoding': 'br;q=0, gzip' },
    decompress: false,
  })
  expect(gzRes.status).toBe(200)
  expect(gzRes.headers.get('Content-Type')?.split(';')[0]).toBe('application/wasm')
  expect(gzRes.headers.get('Content-Encoding')).toBe('gzip')
  expect(gzRes.headers.get('Content-Length')).toBe(String(WASM_GZ.byteLength))
  expect(gzRes.headers.get('Vary')).toBe('Accept-Encoding')
  const gzEtag = gzRes.headers.get('ETag')!
  expect(gzEtag).toEndWith('-gz"')
  expect(gzEtag).not.toBe(brEtag)
  const gzBody = new Uint8Array(await gzRes.arrayBuffer())
  expect(gzBody).toEqual(new Uint8Array(WASM_GZ))
  expect(new Uint8Array(gunzipSync(gzBody))).toEqual(WASM_PAYLOAD)

  // Wildcard selects br
  const starRes = await request('/app.wasm', {
    headers: { 'Accept-Encoding': '*' },
    decompress: false,
  })
  expect(starRes.headers.get('Content-Encoding')).toBe('br')
  expect(starRes.headers.get('ETag')).toBe(brEtag)

  // Falls back from missing .br sidecar to available .gz sidecar
  const fallbackGz = await request('/assets/gz-only.js', {
    headers: { 'Accept-Encoding': 'br, gzip' },
    decompress: false,
  })
  expect(fallbackGz.status).toBe(200)
  expect(fallbackGz.headers.get('Content-Type')?.split(';')[0]).toBe('text/javascript')
  expect(fallbackGz.headers.get('Content-Encoding')).toBe('gzip')
  expect(fallbackGz.headers.get('Content-Length')).toBe(String(GZIP_ONLY_GZ.byteLength))
  expect(fallbackGz.headers.get('Vary')).toBe('Accept-Encoding')

  // Truly missing Accept-Encoding header serves identity with Vary: Accept-Encoding
  const rawIdentity = await rawHttpRequest('/app.wasm')
  expect(rawIdentity.status).toBe(200)
  expect(rawIdentity.headers['content-encoding']).toBeUndefined()
  expect(rawIdentity.headers['content-type']?.split(';')[0]).toBe('application/wasm')
  expect(rawIdentity.headers['content-length']).toBe(String(WASM_PAYLOAD.byteLength))
  expect(rawIdentity.headers['vary']).toBe('Accept-Encoding')
  expect(rawIdentity.body).toEqual(WASM_PAYLOAD)
  const identityEtag = rawIdentity.headers['etag']!
  expect(identityEtag).not.toBe(brEtag)
  expect(identityEtag).not.toBe(gzEtag)

  // HEAD returns empty body with exact headers for compressed and identity representations
  const headBr = await request('/app.wasm', {
    method: 'HEAD',
    headers: { 'Accept-Encoding': 'br' },
  })
  expect(headBr.status).toBe(200)
  expect(headBr.headers.get('Content-Type')?.split(';')[0]).toBe('application/wasm')
  expect(headBr.headers.get('Content-Encoding')).toBe('br')
  expect(headBr.headers.get('Content-Length')).toBe(String(WASM_BR.byteLength))
  expect(headBr.headers.get('Vary')).toBe('Accept-Encoding')
  expect(headBr.headers.get('ETag')).toBe(brEtag)
  expect(await headBr.text()).toBe('')

  // Encoding-scoped If-None-Match never mixes representations
  const br304 = await request('/app.wasm', {
    headers: { 'Accept-Encoding': 'br', 'If-None-Match': brEtag },
  })
  expect(br304.status).toBe(304)
  expect(br304.headers.get('Vary')).toBe('Accept-Encoding')

  const brEtagForGz = await request('/app.wasm', {
    headers: { 'Accept-Encoding': 'br;q=0, gzip', 'If-None-Match': brEtag },
    decompress: false,
  })
  expect(brEtagForGz.status).toBe(200)
  expect(brEtagForGz.headers.get('Content-Encoding')).toBe('gzip')

  const brEtagForIdentity = await rawHttpRequest('/app.wasm', 'GET', { 'If-None-Match': brEtag })
  expect(brEtagForIdentity.status).toBe(200)
  expect(brEtagForIdentity.headers['content-encoding']).toBeUndefined()

  const id304 = await rawHttpRequest('/app.wasm', 'GET', { 'If-None-Match': identityEtag })
  expect(id304.status).toBe(304)
  expect(id304.headers['vary']).toBe('Accept-Encoding')

  // Explicit identity;q=0 or *;q=0 without a matching sidecar returns 406 with isolation + Vary
  const notAcceptableIndex = await rawHttpRequest('/', 'GET', {
    'Accept-Encoding': 'br, identity;q=0',
  })
  expect(notAcceptableIndex.status).toBe(406)
  expect(notAcceptableIndex.headers['cross-origin-opener-policy']).toBe('same-origin')
  expect(notAcceptableIndex.headers['cross-origin-embedder-policy']).toBe('require-corp')
  expect(notAcceptableIndex.headers['cross-origin-resource-policy']).toBe('same-origin')
  expect(notAcceptableIndex.headers['vary']).toBe('Accept-Encoding')

  const notAcceptableWildcard = await rawHttpRequest('/app.wasm', 'GET', {
    'Accept-Encoding': '*;q=0',
  })
  expect(notAcceptableWildcard.status).toBe(406)
  expect(notAcceptableWildcard.headers['vary']).toBe('Accept-Encoding')
})

test('missing files, malformed escapes, sidecar symlink escapes and out-of-tree paths stay isolated', async () => {
  for (const path of [
    '/missing',
    '/assets',
    '/%zz',
    '/..%2fdist-private',
    '/escape',
    '/assets%2f..%2findex.html',
  ])
    expect((await request(path)).status).toBe(404)
  expect((await request('/', { method: 'POST' })).status).toBe(405)
  const unstaged = await request('/assets/missing.js')
  expect(unstaged.status).toBe(404)
  expect(unstaged.headers.get('X-Waffle-Build')).toBeNull()

  const escapeBr = await request('/escape-br.wasm', {
    headers: { 'Accept-Encoding': 'br' },
    decompress: false,
  })
  expect(escapeBr.status).toBe(404)
  expect(await escapeBr.text()).not.toContain('outside')

  const escapeGz = await request('/escape-gz.wasm', {
    headers: { 'Accept-Encoding': 'gzip' },
    decompress: false,
  })
  expect(escapeGz.status).toBe(404)
  expect(await escapeGz.text()).not.toContain('outside')
})

test('preview configures Bun.serve with an extended idleTimeout', async () => {
  expect(PREVIEW_IDLE_TIMEOUT_SECONDS).toBe(120)
  const serveSpy = spyOn(Bun, 'serve')
  const instance = preview(root, 0)
  try {
    expect(serveSpy).toHaveBeenCalledTimes(1)
    const options = serveSpy.mock.calls[0]![0] as { idleTimeout?: number }
    expect(options.idleTimeout).toBe(PREVIEW_IDLE_TIMEOUT_SECONDS)
  } finally {
    serveSpy.mockRestore()
    await instance.stop(true)
  }
})

test('shutdown releases the listening port', async () => {
  const first = preview(root, 0)
  const { port } = first
  await first.stop(true)
  const second = preview(root, port)
  await second.stop(true)
})
