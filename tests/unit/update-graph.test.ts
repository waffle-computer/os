import { expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { posix } from 'node:path'
import { SystemLoad } from '../../src/session/load'
import { PageLoad, type Owner } from '../../scripts/update-contract'
import { networkDependency, requiredAssets } from '../required-assets'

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

/** A CSS-only shared chunk has no JS facade and may take the name of either importer. */
function stylesheet(marker: string): string {
  const matches = files.filter(
    (file) => file.endsWith('.css') && readFileSync('dist/assets/' + file, 'utf8').includes(marker),
  )
  expect(matches).toHaveLength(1)
  return '/assets/' + matches[0]
}

const FONT = stylesheet('jetbrains-mono-latin-wght-normal-')
const PRESENTATION = stylesheet('.waffle-desktop')
const STYLESHEETS = new Map([
  [asset('bootloader'), [stylesheet('.boot-diag-table'), FONT]],
  [asset('desktop'), [FONT]],
  [asset('host'), [PRESENTATION]],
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
    for (const css of STYLESHEETS.get(path) ?? []) expected.add(css)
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
    [[PageLoad.Presentation, named('host')]],
    [
      [PageLoad.Desktop, named('desktop')],
      [PageLoad.Console, RENDERERS.concat(EMULATOR)],
    ],
    [
      [PageLoad.Session, named('browser')],
      [SystemLoad.Network, [graph(SystemLoad.Network)[0]!]],
      [SystemLoad.Boot, named('system', 'terminals', 'first')],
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
  expect(network).toMatch(/^\/assets\/start-/)
  expect(staticImports(network!, readFileSync('dist' + network, 'utf8'))).toContain(
    networkDependency('dist'),
  )
})

test('index.html preloads only the Latin font and emits zero static modulepreload links', () => {
  const latinFonts = files.filter((file) =>
    /^jetbrains-mono-latin-wght-normal-[\w-]+\.woff2$/.test(file),
  )
  expect(latinFonts).toHaveLength(1)
  const latinFont = '/assets/' + latinFonts[0]

  expect(html).not.toContain('rel="modulepreload"')
  expect(html).not.toContain(`href="${FONT}"`)
  expect(html).not.toContain(`href="${PRESENTATION}"`)
  expect(html).toContain(
    `<link rel="preload" as="font" type="font/woff2" crossorigin href="${latinFont}">`,
  )
})

test('POST owns the action button styles and leaves the list and cards in the menu', () => {
  const button = '.wos-tui-ab'
  const styles = Array.from(html.matchAll(/<style\b[^>]*>([^]*?)<\/style>/g), (match) => match[1]!)
  expect(styles.filter((css) => css.includes(button))).toHaveLength(1)
  for (const selector of ['.wos-tui-ali-label', '.wos-tui-card-body']) {
    expect(html).not.toContain(selector)
    expect(graph(PageLoad.Bootloader)).toContain(stylesheet(selector))
  }
  for (const file of files.filter((name) => name.endsWith('.css'))) {
    expect(readFileSync('dist/assets/' + file, 'utf8')).not.toContain(button)
  }
})

test('firmware and Console stay independent of the Solid desktop', () => {
  const indexCode = readFileSync('dist' + asset('index'), 'utf8')
  expect(indexCode).not.toContain('CorruptDisk')
  expect(indexCode).not.toContain('OPFS storage')
  expect(staticImports(asset('index'), indexCode)).toEqual([])
  const needed = graph(PageLoad.Presentation)
  expect(needed).toContain(PRESENTATION)
  expect(needed).toContain(asset('host'))
  for (const owner of [PageLoad.Desktop, PageLoad.Console, PageLoad.Session, PageLoad.Bootloader]) {
    expect(graph(owner)).not.toContain(asset('host'))
    expect(graph(owner)).not.toContain(PRESENTATION)
  }
  const firmware = graph(PageLoad.Bootloader).filter((path) => path.endsWith('.js'))
  for (const path of firmware) expect(readFileSync('dist' + path, 'utf8')).not.toContain('overview')
})

function staticImports(path: string, code: string) {
  return scan
    .scan(code)
    .imports.filter((item) => item.kind === 'import-statement')
    .map((item) => posix.resolve(posix.dirname(path), item.path))
}
