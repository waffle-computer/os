import { expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { posix } from 'node:path'
import { SystemLoad } from '../../src/session/load'
import { META_PREFIX, PageLoad, type Owner } from '../../scripts/update-contract'

const html = readFileSync('dist/index.html', 'utf8')
const scan = new Bun.Transpiler({ loader: 'js' })

const files = readdirSync('dist/assets')

function asset(stem: string, extension = 'js'): string {
  const pattern = new RegExp(`^${stem}-[\\w-]{8}\\.${extension}$`)
  const matches = files.filter((file) => pattern.test(file))
  expect(matches).toHaveLength(1)
  return '/assets/' + matches[0]
}

function graph(owner: Owner) {
  const declaration = new RegExp(`name="${META_PREFIX}${owner}" content="([^"]+)"`)
  const urls = html.match(declaration)?.[1]?.split(' ')
  if (!urls?.length) throw new Error(`Missing loader ${owner}`)
  return urls
}

const STYLESHEETS = new Map([
  [asset('bootloader'), asset('bootloader', 'css')],
  [asset('mode'), asset('mode', 'css')],
])

function collectGraph(roots: readonly string[], seen: Set<string>) {
  const pending = roots.map((root) => asset(root))
  const expected = new Set<string>()
  while (pending.length) {
    const path = pending.pop()!
    if (seen.has(path)) continue
    seen.add(path)
    expected.add(path)
    const css = STYLESHEETS.get(path)
    if (css) expected.add(css)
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
  const independent = [
    [PageLoad.Bootloader, ['bootloader']],
    [PageLoad.Desktop, ['desktop']],
  ] as const
  for (const [owner, roots] of independent) {
    const urls = graph(owner)
    const expected = collectGraph(roots, new Set([indexEntry]))
    expect(urls).toHaveLength(expected.size)
    expect(new Set(urls)).toEqual(expected)
  }

  const sessionSeen = new Set([indexEntry])
  const sessionChain = [
    [PageLoad.Session, ['browser']],
    [SystemLoad.Network, ['runtime']],
    [SystemLoad.Listener, ['dns-forwarder', 'local-listener']],
    [SystemLoad.Boot, ['boot-system']],
  ] as const
  for (const [owner, roots] of sessionChain) {
    const urls = graph(owner)
    const expected = collectGraph(roots, sessionSeen)
    expect(urls).toHaveLength(expected.size)
    expect(new Set(urls)).toEqual(expected)
  }

  const network = graph(SystemLoad.Network)
  expect(network[0]).toMatch(/\/runtime-/)
  expect(network.some((file) => file.includes('/outbound-'))).toBe(true)
  expect(network.some((file) => file.includes('/wafflify-'))).toBe(false)
})

test('index.html preloads shared startup modules and Latin font without preloading lazy roots or lazy CSS', () => {
  const desktopRoot = asset('desktop')
  const browserRoot = asset('browser')
  const bootloaderRoot = asset('bootloader')
  const modeStyle = asset('mode', 'css')
  const latinFonts = files.filter((file) =>
    /^jetbrains-mono-latin-wght-normal-[\w-]+\.woff2$/.test(file),
  )
  expect(latinFonts).toHaveLength(1)
  const latinFont = '/assets/' + latinFonts[0]

  const expectedModulePreloads = graph(PageLoad.Desktop).filter(
    (url) => url !== desktopRoot && url.endsWith('.js'),
  )
  const actualModulePreloads = Array.from(
    html.matchAll(/<link rel="modulepreload" crossorigin href="([^"]+)">/g),
    (match) => match[1]!,
  )
  expect(actualModulePreloads.toSorted()).toEqual(expectedModulePreloads.toSorted())
  expect(actualModulePreloads).not.toContain(desktopRoot)
  expect(actualModulePreloads).not.toContain(browserRoot)
  expect(actualModulePreloads).not.toContain(bootloaderRoot)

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
