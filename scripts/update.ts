import { build, type HtmlTagDescriptor, type Plugin, type Rolldown } from 'vite'
import { SystemLoad } from '../src/session/load.ts'
import { PageLoad, META_PREFIX, type Owner } from './update-contract.ts'

const SOURCES: Record<Owner, readonly string[]> = {
  [PageLoad.Bootloader]: ['/src/bootloader/bootloader.ts'],
  [PageLoad.Desktop]: ['/src/ui/desktop.ts'],
  // Which renderer opens depends on the browser, and each one can be the only one that works.
  [PageLoad.Console]: [
    '/ghostty-webgpu/dist/render/canvas/renderer.js',
    '/ghostty-webgpu/dist/render/dom/renderer.js',
    '/ghostty-webgpu/dist/render/webgl/renderer.js',
    '/ghostty-webgpu/dist/render/webgpu/renderer.js',
    '/ghostty-webgpu/dist/render/shared/fallback.js',
  ],
  [PageLoad.Session]: ['/src/session/browser.ts'],
  [SystemLoad.Network]: ['/@waffle-os/runtime/browser/net/runtime.ts'],
  [SystemLoad.Listener]: [
    '/@waffle-os/runtime/browser/net/dns-forwarder.ts',
    '/@waffle-os/runtime/browser/net/local-listener.ts',
  ],
  // The boot also starts the process service, which the runtime imports beside `boot-system`.
  [SystemLoad.Boot]: [
    '/@waffle-os/runtime/runtime/boot-system.ts',
    '/@waffle-os/runtime/browser/process-broker.ts',
    '/@waffle-os/runtime/proc/supervisor.ts',
  ],
}

const RENDER_CODE = '/ghostty-webgpu/dist/render/'
/** The terminal opens without these: faster drawing, and ligatures, which the page leaves off. */
const OPTIONAL_RENDER_CODE: readonly string[] = [
  RENDER_CODE + 'pixels/kernel.js',
  RENDER_CODE + 'pixels/stamp-target.js',
  RENDER_CODE + 'shared/ligatures/finder.js',
]

/** Files a load fetches by URL, by the names their package gives them. */
const FETCHED: Partial<Record<Owner, readonly string[]>> = {
  [PageLoad.Console]: ['ghostty-vt.wasm', 'bridge.wasm'],
}

/**
 * The page starts these separately. Within one, each load runs after the ones before it, so it lists
 * only the files they have not loaded.
 */
const LOAD_CHAINS: readonly (readonly Owner[])[] = [
  [PageLoad.Bootloader],
  [PageLoad.Desktop, PageLoad.Console],
  [PageLoad.Session, SystemLoad.Network, SystemLoad.Listener, SystemLoad.Boot],
]

const LATIN_FONT_ASSET = /^assets\/jetbrains-mono-latin-wght-normal-[\w-]+\.woff2$/
const FONT_WOFF2_TYPE = 'font/woff2'
const LINK_REL_PRELOAD = 'preload'
const PRELOAD_AS_FONT = 'font'

function findEntryChunk(bundle: Rolldown.OutputBundle, source: string): Rolldown.OutputChunk {
  const root = Object.values(bundle).find(
    (item): item is Rolldown.OutputChunk =>
      item.type === 'chunk' && Boolean(item.facadeModuleId?.endsWith(source)),
  )
  if (!root) throw new Error(`No lazy entry for ${source}`)
  return root
}

/** A new version of the terminal can add a renderer, and its file has to be listed too. */
function checkRenderers(bundle: Rolldown.OutputBundle): void {
  const known = SOURCES[PageLoad.Console].concat(OPTIONAL_RENDER_CODE)
  for (const item of Object.values(bundle)) {
    if (item.type !== 'chunk' || !item.isDynamicEntry) continue
    const source = item.facadeModuleId
    if (!source?.includes(RENDER_CODE) || known.some((file) => source.endsWith(file))) continue
    throw new Error(`Unlisted renderer file: ${source}`)
  }
}

/** Follow static edges only. Optional accelerators and other dynamic imports prove nothing. */
function collectRequiredFiles(
  bundle: Rolldown.OutputBundle,
  sources: readonly string[],
  loaded: Set<string>,
): string[] {
  const files = new Set<string>()
  function add(name: string) {
    const chunk = bundle[name]
    if (chunk?.type !== 'chunk' || loaded.has(name) || files.has(name)) return
    files.add(name)
    for (const dependency of chunk.imports) add(dependency)
    for (const css of chunk.viteMetadata?.importedCss ?? []) files.add(css)
  }
  for (const source of sources) add(findEntryChunk(bundle, source).fileName)
  for (const file of files) loaded.add(file)
  return Array.from(files)
}

function findAsset(bundle: Rolldown.OutputBundle, name: string): string {
  const asset = Object.values(bundle).find(
    (item) => item.type === 'asset' && item.names.includes(name),
  )
  if (!asset) throw new Error(`No asset for ${name}`)
  return asset.fileName
}

function requiredTag(
  bundle: Rolldown.OutputBundle,
  owner: Owner,
  loaded: Set<string>,
): HtmlTagDescriptor {
  const fetched = (FETCHED[owner] ?? []).map((name) => findAsset(bundle, name))
  const content = collectRequiredFiles(bundle, SOURCES[owner], loaded)
    .concat(fetched)
    .map((name) => '/' + name)
    .join(' ')
  return { tag: 'meta', attrs: { name: META_PREFIX + owner, content } }
}

function findLatinFontAsset(bundle: Rolldown.OutputBundle): string | undefined {
  const asset = Object.values(bundle).find(
    (item) => item.type === 'asset' && LATIN_FONT_ASSET.test(item.fileName),
  )
  return asset?.fileName
}

/**
 * Preload only the primary Latin font face in parallel with the entry script.
 * Lazy JS and CSS chunks stay out of static HTML preloads so `?boot=menu` fetches no desktop or
 * session helpers and Vite creates `<link>` elements inside `requiredLoad()` for stale-chunk
 * update verification.
 */
function preloadTags(bundle: Rolldown.OutputBundle): HtmlTagDescriptor[] {
  const latinFont = findLatinFontAsset(bundle)
  if (!latinFont) return []
  return [
    {
      tag: 'link',
      attrs: {
        rel: LINK_REL_PRELOAD,
        as: PRELOAD_AS_FONT,
        type: FONT_WOFF2_TYPE,
        crossorigin: true,
        href: '/' + latinFont,
      },
    },
  ]
}

/** Compile the entry fallback separately so it can run before any external script. */
async function fallback(): Promise<string> {
  const output = await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      lib: { entry: 'src/update/entry.ts', formats: ['iife'], name: 'entry' },
    },
  })
  const result = Array.isArray(output) ? output[0] : output
  if (!result || !('output' in result)) throw new Error('Missing entry fallback')
  return result.output[0].code
}

export function updateRecovery(): Plugin {
  return {
    name: 'waffle-update-recovery',
    apply: 'build',
    async transformIndexHtml(html, { bundle, chunk }) {
      if (!bundle || !chunk) throw new Error('No entry chunk')
      checkRenderers(bundle)
      const required = LOAD_CHAINS.flatMap((owners) => {
        const loaded = new Set([chunk.fileName])
        return owners.map((owner) => requiredTag(bundle, owner, loaded))
      })
      const tags = required.concat(preloadTags(bundle))
      const entry = '<script type="module"'
      if (!html.includes(entry)) throw new Error('Missing module script')
      const inline = await fallback()
      return { html: html.replace(entry, () => `<script>${inline}</script>\n    ${entry}`), tags }
    },
  }
}
