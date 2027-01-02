import { expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { posix } from 'node:path'
import { SystemLoad } from '../../src/session/load'
import { CONSOLE_GRAPH, type ConsoleGraph } from '../../scripts/console-graph'
import { FIRST_FILES_ID, type EarlyFiles } from '../../src/early/contract'
import { PageLoad, type Owner } from '../../scripts/update-contract'
import { networkDependency, requiredAssets } from '../required-assets'

const html = readFileSync('dist/index.html', 'utf8')
const { allowed, forbidden } = JSON.parse(
  readFileSync('dist/' + CONSOLE_GRAPH, 'utf8'),
) as ConsoleGraph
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
const DESKTOP = stylesheet('.wos-system-log')
const PAGE = stylesheet('.wos-confirm-bar')
const STYLESHEETS = new Map([
  [asset('bootloader'), [stylesheet('.boot-diag-table'), FONT]],
  [asset('page'), [PAGE, FONT]],
  [asset('desktop'), [DESKTOP]],
  [asset('host'), [PRESENTATION]],
])

/** Every renderer has the same name, and which one opens depends on the browser. */
const RENDERERS = files
  .filter((file) => /^(?:renderer|fallback)-[\w-]{8}\.js$/.test(file))
  .map((file) => '/assets/' + file)
const EMULATOR = [asset('ghostty-vt', 'wasm'), asset('bridge', 'wasm')]
// Identify Canvas independently of the manifest under test. Only Canvas can switch to pixel stamps.
const STAMPS = asset('stamp-target')
const CANVAS = RENDERERS.filter((file) => importsOf(file, 'dynamic-import').includes(STAMPS))

function collectGraph(roots: readonly string[], seen: Set<string>) {
  const pending = Array.from(roots)
  const expected = new Set<string>()
  while (pending.length) {
    const path = pending.pop()!
    if (seen.has(path)) continue
    seen.add(path)
    expected.add(path)
    pending.push(...(STYLESHEETS.get(path) ?? []))
    if (!path.endsWith('.js')) continue
    pending.push(...importsOf(path))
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
  expect(CANVAS).toHaveLength(1)
  expect(RENDERERS.filter((file) => allowed.includes(file))).toEqual(CANVAS)
  const named = (...stems: readonly string[]) => stems.map((stem) => asset(stem))
  const chains = [
    [[PageLoad.Bootloader, named('bootloader')]],
    [[PageLoad.Page, named('page')]],
    [[PageLoad.Presentation, named('host')]],
    [
      [PageLoad.Console, named('console')],
      [PageLoad.TextTerminal, CANVAS.concat(EMULATOR)],
    ],
    [
      [PageLoad.Desktop, named('desktop')],
      [PageLoad.DesktopTerminal, RENDERERS.concat(EMULATOR)],
    ],
    [
      [PageLoad.Session, named('browser')],
      [SystemLoad.Network, [graph(SystemLoad.Network)[0]!]],
      [SystemLoad.Boot, named('system', 'terminals')],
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
  expect(importsOf(network!)).toContain(networkDependency('dist'))
})

test('the HTML parser can request only the entry and one Latin font', async () => {
  const latinFonts = files.filter((file) =>
    /^jetbrains-mono-latin-wght-normal-[\w-]+\.woff2$/.test(file),
  )
  expect(latinFonts).toHaveLength(1)
  const latinFont = '/assets/' + latinFonts[0]

  const urls: string[] = []
  const parser = new HTMLRewriter().on('link[href], script[src]', {
    element(element) {
      const url = element.getAttribute('href') ?? element.getAttribute('src')!
      if (!url.startsWith('data:')) urls.push(url)
    },
  })
  await parser.transform(new Response(html)).text()
  urls.sort()
  expect(urls).toEqual([asset('index'), latinFont])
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
  expect(importsOf(asset('index'))).toEqual([])
  const needed = graph(PageLoad.Presentation)
  expect(needed).toContain(PRESENTATION)
  expect(needed).toContain(asset('host'))
  for (const owner of [
    PageLoad.Page,
    PageLoad.Desktop,
    PageLoad.Console,
    PageLoad.Session,
    PageLoad.Bootloader,
  ]) {
    expect(graph(owner)).not.toContain(asset('host'))
    expect(graph(owner)).not.toContain(PRESENTATION)
  }
  const firmware = graph(PageLoad.Bootloader).filter((path) => path.endsWith('.js'))
  for (const path of firmware) expect(readFileSync('dist' + path, 'utf8')).not.toContain('overview')
})

test('both boot targets leave command parsing and peer lookup for the first guest request', () => {
  const owners = Object.values(PageLoad)
  const startup = new Set(owners.flatMap(graph).concat(Object.values(SystemLoad).flatMap(graph)))
  for (const stem of [
    'cli',
    'desktop-options',
    'open-input',
    'window-input',
    'theme-input',
    'peer-terminal',
  ]) {
    expect(startup.has(asset(stem))).toBe(false)
  }
})

test('all built files have one verdict and Console preloads and update evidence stay inside it', () => {
  const all = files.map((file) => '/assets/' + file)
  const classified = allowed.concat(forbidden)
  classified.sort()
  all.sort()
  expect(classified).toEqual(all)
  const match = html.match(
    new RegExp(`<script type="application/json" id="${FIRST_FILES_ID}">([^]*?)</script>`),
  )
  const early = JSON.parse(match![1]!) as EarlyFiles
  const shared = early.terminal.concat(
    early.system,
    early.supportWorker,
    early.downloads,
    early.kernel,
  )
  const owners = [
    PageLoad.Bootloader,
    PageLoad.Page,
    PageLoad.Console,
    PageLoad.TextTerminal,
    PageLoad.Session,
    SystemLoad.Network,
    SystemLoad.Boot,
  ]
  for (const path of shared.concat(owners.flatMap(graph))) expect(allowed).toContain(path)
  expect(shared.some((file) => file.endsWith('.css'))).toBe(false)
  expect(early.terminal).toContain(CANVAS[0]!)
  expect(early.downloads).toEqual(EMULATOR)
  expect(early.supportWorker).toBe(asset('support'))
  const { pixels, display, renderers } = early.desktop
  for (const path of pixels.concat(display, Object.values(renderers).flat())) {
    expect(forbidden).toContain(path)
    expect(shared).not.toContain(path)
  }
})

test('Desktop alone owns window controls, Wayland, system messages and the pixel renderer', () => {
  for (const selector of [
    '.wos-win-grips',
    '.wayland-popup',
    '.wos-launcher',
    '.wos-wm-strip',
    '.wos-top-bar',
  ]) {
    expect(stylesheet(selector)).toBe(DESKTOP)
  }
  for (const file of [
    PRESENTATION,
    DESKTOP,
    asset('desktop'),
    asset('host'),
    asset('compositor-worker'),
    asset('canvas-compose', 'wasm'),
    asset('canvas-compose-scalar', 'wasm'),
    STAMPS,
  ]) {
    expect(forbidden).toContain(file)
  }
  expect(allowed).toContain(asset('wafflify', 'wasm'))
  expect(allowed).toContain(PAGE)
  expect(allowed).toContain(FONT)
})

function importsOf(path: string, kind = 'import-statement') {
  return scan
    .scan(readFileSync('dist' + path, 'utf8'))
    .imports.filter((item) => item.kind === kind)
    .map((item) => posix.resolve(posix.dirname(path), item.path))
}
