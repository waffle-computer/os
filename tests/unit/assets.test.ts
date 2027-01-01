import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fetchVerifiedCatalog, selectFamilies } from '../../scripts/release-pin.ts'

const APP_WASM = new Set(['ghostty-vt', 'bridge', 'canvas-compose', 'canvas-compose-scalar'])
const RUNTIME_WASM = new Set(['wafflify', 'kernel', 'kernel-lanes'])

test('guest payloads stay on the release origin instead of bundling into dist/assets', () => {
  const files = readdirSync('dist/assets')
  expect(files.filter((name) => name.endsWith('.tgz'))).toEqual([])
  const allowed = Array.from(APP_WASM).concat(Array.from(RUNTIME_WASM))
  const guestWasms = files.filter(
    (name) => name.endsWith('.wasm') && !allowed.some((prefix) => name.startsWith(prefix + '-')),
  )
  expect(guestWasms).toEqual([])
})

test('the licenses and notices of every program in a home ship as the release has them', async () => {
  const catalog = await fetchVerifiedCatalog()
  for (const { name, artifacts } of selectFamilies(catalog)) {
    const notices = artifacts.filter((artifact) => artifact.mediaType.startsWith('text/plain'))
    const names = notices.map((notice) => notice.filename)
    expect(names).toContain(`${name}-NOTICES.txt`)
    expect(names.some((file) => file.startsWith(`${name}-license-`))).toBe(true)
    for (const notice of notices) {
      const bytes = readFileSync(join('dist/notices', name, notice.filename))
      expect(bytes.byteLength).toBe(notice.bytes)
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(notice.sha256)
    }
  }
})

test('installed @waffle-os/runtime LICENSE ships unchanged in dist/notices', () => {
  expect(
    readFileSync('dist/notices/runtime/LICENSE').equals(
      readFileSync('node_modules/@waffle-os/runtime/LICENSE'),
    ),
  ).toBe(true)
})

test('Ghostty and both canvas compositors ship as intact same-origin Wasm assets', () => {
  const files = readdirSync('dist/assets')
  for (const name of APP_WASM) {
    const expected = readFileSync(join('node_modules/ghostty-webgpu', name + '.wasm'))
    expect(
      files.some(
        (file) =>
          file.startsWith(name + '-') &&
          file.endsWith('.wasm') &&
          readFileSync(join('dist/assets', file)).equals(expected),
      ),
      name,
    ).toBe(true)
  }
  expect(
    files.some((file) => file.startsWith('jetbrains-mono-latin-') && file.endsWith('.woff2')),
  ).toBe(true)
})
