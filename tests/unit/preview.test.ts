import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { preview } from '../../scripts/preview-server'

const files = {
  'index.html': 'text/html',
  'assets/worker.js': 'text/javascript',
  'site.css': 'text/css',
  'python-stdlib.json': 'application/json',
  'cat.wasm': 'application/wasm',
  'mono.woff2': 'font/woff2',
  'notice.txt': 'text/plain',
  'logo.svg': 'image/svg+xml',
  'python-blobs/abcd': 'application/octet-stream',
}
const dir = await mkdtemp(join(tmpdir(), 'waffle-preview-'))
const root = join(dir, 'dist')
let server: ReturnType<typeof preview>

beforeAll(async () => {
  await mkdir(join(root, 'assets'), { recursive: true })
  await mkdir(join(root, 'python-blobs'))
  for (const name of Object.keys(files)) await writeFile(join(root, name), name)
  await writeFile(join(dir, 'dist-private'), 'outside')
  await symlink('../dist-private', join(root, 'escape'))
  server = preview(root, 0)
})

afterAll(async () => {
  await server?.stop(true)
  await rm(dir, { recursive: true })
})

async function request(path: string, init?: RequestInit) {
  const response = await fetch(new URL(path, server.url), init)
  expect(response.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin')
  expect(response.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp')
  expect(response.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin')
  return response
}

test('the staged site isolates documents, workers, fonts and guest payloads', async () => {
  for (const [file, type] of Object.entries(files)) {
    const path = file === 'index.html' ? '/' : file
    const response = await request(path)
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')?.split(';')[0]).toBe(type)
    expect(await response.text()).toBe(file)
    const headers = { 'If-None-Match': response.headers.get('ETag')! }
    expect((await request(path, { headers })).status).toBe(304)
  }
  expect(await (await request('/', { method: 'HEAD' })).text()).toBe('')
})

test('missing files, malformed escapes and out-of-tree paths stay isolated', async () => {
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
})

test('shutdown releases the listening port', async () => {
  const first = preview(root, 0)
  const { port } = first
  await first.stop(true)
  const second = preview(root, port)
  await second.stop(true)
})
