import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pageNotices } from '../../scripts/program-assets.ts'
import { fetchVerifiedCatalog, selectFamilies } from '../../scripts/release-pin.ts'

const APP_WASM = new Set(['ghostty-vt', 'bridge', 'canvas-compose', 'canvas-compose-scalar'])
const RUNTIME_WASM = new Set(['wafflify', 'kernel', 'kernel-lanes', 'exchange'])

test('the built page excludes the standalone terminal, example workspace and command resolver', () => {
  const resolver = /waffle-demos|\/demos\/|waffle-os-preview-demos/
  const samples = /\/Projects\/waffle-os|fastfetch  ls  pwd|⑂ main|\\u2442 main/
  const scripts = readdirSync('dist/assets')
    .filter((name) => name.endsWith('.js'))
    .map((name) => join('dist/assets', name))
  expect(scripts.length).toBeGreaterThan(0)
  for (const path of scripts.concat('dist/index.html')) {
    const source = readFileSync(path, 'utf8')
    expect(source.match(resolver)?.[0], path).toBeUndefined()
    expect(source.match(samples)?.[0], path).toBeUndefined()
  }
})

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
  const index = readFileSync('dist/notices/programs.html', 'utf8')
  const links = Array.from(index.matchAll(/href="([^"]+)"/g), (match) => match[1])
  const expected: string[] = []
  for (const { name, artifacts } of selectFamilies(catalog)) {
    const notices = artifacts.filter((artifact) => artifact.mediaType.startsWith('text/plain'))
    const names = notices.map((notice) => notice.filename)
    expect(names).toContain(`${name}-NOTICES.txt`)
    expect(names.some((file) => file.startsWith(`${name}-license-`))).toBe(true)
    for (const notice of notices) {
      expected.push(`/notices/${name}/${notice.filename}`)
      const bytes = readFileSync(join('dist/notices', name, notice.filename))
      expect(bytes.byteLength).toBe(notice.bytes)
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(notice.sha256)
    }
  }
  links.sort()
  expected.sort()
  expect(links).toEqual(expected)
})

const STATIC_NOTICES = [
  ['runtime/LICENSE', 'node_modules/@waffle-os/runtime/LICENSE'],
  ['ghostty-webgpu/LICENSE.txt', 'node_modules/ghostty-webgpu/LICENSE'],
  [
    'ghostty-webgpu/THIRD_PARTY_NOTICES.md.txt',
    'node_modules/ghostty-webgpu/THIRD_PARTY_NOTICES.md',
  ],
  [
    '@fontsource-variable/jetbrains-mono/LICENSE.txt',
    'node_modules/@fontsource-variable/jetbrains-mono/LICENSE',
  ],
  ['@fontsource-variable/geist/LICENSE.txt', 'node_modules/@fontsource-variable/geist/LICENSE'],
  ['tailwindcss/LICENSE.txt', 'node_modules/tailwindcss/LICENSE'],
  ['desktop/themes.txt', 'src/desktop/themes/LICENSE.txt'],
  ['desktop/icons.txt', 'src/desktop/icons/LICENSE.txt'],
] as const

const LIBRARIES = 'notices/desktop/libraries.txt'

test('page notices group equal texts once and leave separately shipped licenses alone', () => {
  const packages = ['solid-js', '@solidjs/web', '@kobalte/core', '@kobalte/utils', 'ghostty-webgpu']
  const ids = packages.map((name) => resolve('node_modules', name, 'package.json'))
  const notices = pageNotices(ids.concat(ids))
  const text = new TextDecoder().decode(notices.get(LIBRARIES))
  expect(text).toContain('@solidjs/web, solid-js\n\n')
  expect(text).toContain('@kobalte/core, @kobalte/utils\n\n')
  expect(text.split(readFileSync('node_modules/solid-js/LICENSE', 'utf8'))).toHaveLength(2)
  expect(text).not.toContain('ghostty-webgpu')
  expect(pageNotices(ids.toReversed()).get(LIBRARIES)).toEqual(notices.get(LIBRARIES))
  for (const [path, source] of STATIC_NOTICES)
    expect(notices.get('notices/' + path)).toEqual(readFileSync(source))
})

test('the built site ships its runtime, terminal, fonts, themes and desktop library notices', () => {
  for (const [path, source] of STATIC_NOTICES)
    expect(readFileSync(join('dist/notices', path))).toEqual(readFileSync(source))
  const licenses = readFileSync(join('dist', LIBRARIES), 'utf8')
  for (const name of [
    '@solidjs/web',
    '@solidjs/signals',
    'solid-js',
    '@lucide/solid',
    '@shaulavo/hotkeys',
    '@kobalte/core',
    'smol-toml',
    'fuzzysort',
  ]) {
    const filename = name === '@kobalte/core' ? 'LICENSE.md' : 'LICENSE'
    expect(licenses).toContain(name)
    expect(licenses.split(readFileSync(join('node_modules', name, filename), 'utf8'))).toHaveLength(
      2,
    )
  }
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
