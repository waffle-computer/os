import { expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { posix } from 'node:path'
import { SystemLoad } from '../../src/session/load'
import { PageLoad, type Owner } from '../../scripts/update-contract'
import { networkDependency, requiredAssets, wafflifyLoaders } from '../required-assets'

const html = readFileSync('dist/index.html', 'utf8')
const scan = new Bun.Transpiler({ loader: 'js' })

const files = readdirSync('dist/assets')

function asset(stem: string, extension = 'js'): string {
  const pattern = new RegExp(`^${stem}-[\\w-]{8}\\.${extension}$`)
  const matches = files.filter((file) => pattern.test(file))
  expect(matches).toHaveLength(1)
  return '/assets/' + matches[0]
}

const graph = (owner: Owner) => requiredAssets('dist', owner)

const STYLESHEETS = new Map([
  [asset('bootloader'), asset('bootloader', 'css')],
  [asset('mode'), asset('mode', 'css')],
])

/** Every renderer has the same name, and which one opens depends on the browser. */
const RENDERERS = files
  .filter((file) => /^(?:renderer|fallback)-[\w-]{8}\.js$/.test(file))
  .map((file) => '/assets/' + file)
const EMULATOR = [asset('ghostty-vt', 'wasm'), asset('bridge', 'wasm')]

function collectGraph(roots: readonly string[], seen: Set<string>) {
  const pending = Array.from(roots)
  const expected = new Set<string>()
  while (pending.length) {
    const path = pending.pop()!
    if (seen.has(path)) continue
    seen.add(path)
    expected.add(path)
    const css = STYLESHEETS.get(path)
    if (css) expected.add(css)
    if (!path.endsWith('.js')) continue
    const code = readFileSync('dist' + path, 'utf8')
    pending.push(...staticImports(path, code))
  }
  return expected
}

test('the inline recovery runs before the emitted entry and the raw document has no build ID', () => {
  expect(html).toContain('<head>')
  expect(html).not.toContain('<meta name="waffle-build"')
  expect(html).toMatch(/<script>[^]*<\/script>\s*<script type="module"[^>]+src="\/assets\/index-/)
})

test('each loader lists only its new static graph and stylesheet for its DAG dominators', () => {
  const indexEntry = asset('index')
  expect(RENDERERS).toHaveLength(5)
  const named = (...stems: readonly string[]) => stems.map((stem) => asset(stem))
  const chains = [
    [[PageLoad.Bootloader, named('bootloader')]],
    [
      [PageLoad.Desktop, named('desktop')],
      [PageLoad.Console, RENDERERS.concat(EMULATOR)],
    ],
    [
      [PageLoad.Session, named('browser')],
      [SystemLoad.Network, named('runtime')],
      [SystemLoad.Listener, named('dns-forwarder', 'local-listener')],
      [SystemLoad.Boot, named('boot-system', 'process-broker', 'supervisor')],
    ],
  ] as const
  for (const chain of chains) {
    const seen = new Set([indexEntry])
    for (const [owner, roots] of chain) {
      const urls = graph(owner)
      const expected = collectGraph(roots, seen)
      expect(urls).toHaveLength(expected.size)
      expect(new Set(urls)).toEqual(expected)
    }
  }

  const [network] = graph(SystemLoad.Network)
  expect(network).toBe(asset('runtime'))
  expect(staticImports(network!, readFileSync('dist' + network, 'utf8'))).toContain(
    networkDependency('dist'),
  )
})

test('only the boot loads Wafflify, from one file', () => {
  const owners: readonly Owner[] = Object.values({ ...PageLoad, ...SystemLoad })
  const loaders = owners.flatMap((owner) =>
    wafflifyLoaders('dist', owner).map((path) => ({ owner, path })),
  )
  expect(loaders).toEqual([{ owner: SystemLoad.Boot, path: expect.any(String) }])
})

test('index.html preloads only the Latin font and emits zero static modulepreload links', () => {
  const modeStyle = asset('mode', 'css')
  const latinFonts = files.filter((file) =>
    /^jetbrains-mono-latin-wght-normal-[\w-]+\.woff2$/.test(file),
  )
  expect(latinFonts).toHaveLength(1)
  const latinFont = '/assets/' + latinFonts[0]

  expect(html).not.toContain('rel="modulepreload"')
  expect(html).not.toContain(`href="${modeStyle}"`)
  expect(html).toContain(
    `<link rel="preload" as="font" type="font/woff2" crossorigin href="${latinFont}">`,
  )
})

test('entry index and shared mode chunks stay decoupled from runtime storage and WmEngine', () => {
  const indexCode = readFileSync('dist' + asset('index'), 'utf8')
  const modeCode = readFileSync('dist' + asset('mode'), 'utf8')
  expect(indexCode).not.toContain('CorruptDisk')
  expect(indexCode).not.toContain('OPFS storage')
  expect(staticImports(asset('mode'), modeCode)).toEqual([])
  expect(modeCode).not.toContain('overview')
})

function staticImports(path: string, code: string) {
  return scan
    .scan(code)
    .imports.filter((item) => item.kind === 'import-statement')
    .map((item) => posix.resolve(posix.dirname(path), item.path))
}
