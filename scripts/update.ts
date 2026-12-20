import { build, type HtmlTagDescriptor, type Plugin, type Rolldown } from 'vite'
import { SystemLoad } from '../src/session/load.ts'
import { PageLoad, META_PREFIX, type Owner } from './update-contract.ts'

const SOURCES: Record<Owner, readonly string[]> = {
  [PageLoad.Bootloader]: ['/src/bootloader/bootloader.ts'],
  [PageLoad.Desktop]: ['/src/ui/desktop.ts'],
  [PageLoad.Session]: ['/src/session/browser.ts'],
  [SystemLoad.Network]: ['/@waffle-os/runtime/browser/net/runtime.ts'],
  [SystemLoad.Listener]: [
    '/@waffle-os/runtime/browser/net/dns-forwarder.ts',
    '/@waffle-os/runtime/browser/net/local-listener.ts',
  ],
  [SystemLoad.Boot]: ['/@waffle-os/runtime/runtime/boot-system.ts'],
}

const INDEPENDENT_LOADS: readonly Owner[] = [PageLoad.Bootloader, PageLoad.Desktop]
const SESSION_CHAIN: readonly Owner[] = [
  PageLoad.Session,
  SystemLoad.Network,
  SystemLoad.Listener,
  SystemLoad.Boot,
]

const LATIN_FONT_ASSET = /^assets\/jetbrains-mono-latin-wght-normal-[\w-]+\.woff2$/
const JS_EXTENSION = '.js'
const FONT_WOFF2_TYPE = 'font/woff2'
const LINK_REL = {
  ModulePreload: 'modulepreload',
  Preload: 'preload',
} as const
const PRELOAD_AS = {
  Font: 'font',
} as const

function findEntryChunk(bundle: Rolldown.OutputBundle, source: string): Rolldown.OutputChunk {
  const root = Object.values(bundle).find(
    (item): item is Rolldown.OutputChunk =>
      item.type === 'chunk' && Boolean(item.facadeModuleId?.endsWith(source)),
  )
  if (!root) throw new Error(`No lazy entry for ${source}`)
  return root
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

function requiredFiles(
  bundle: Rolldown.OutputBundle,
  sources: readonly string[],
  loaded: Set<string>,
): string {
  return collectRequiredFiles(bundle, sources, loaded)
    .map((name) => '/' + name)
    .join(' ')
}

function findLatinFontAsset(bundle: Rolldown.OutputBundle): string | undefined {
  const asset = Object.values(bundle).find(
    (item) => item.type === 'asset' && LATIN_FONT_ASSET.test(item.fileName),
  )
  return asset?.fileName
}

/**
 * Preload shared startup helper modules and the primary Latin font face in parallel with the entry
 * script. Lazy root chunks (`desktop-*.js`, `browser-*.js`, `bootloader-*.js`) and lazy CSS
 * (`mode-*.css`) stay out of static HTML preloads so `?boot=menu` fetches no desktop/session
 * bundles and stale-chunk verification observes fresh `<link>` errors during `requiredLoad()`.
 */
function preloadTags(bundle: Rolldown.OutputBundle, entryFile: string): HtmlTagDescriptor[] {
  const desktopRoot = findEntryChunk(bundle, SOURCES[PageLoad.Desktop][0]!).fileName
  const desktopFiles = collectRequiredFiles(bundle, SOURCES[PageLoad.Desktop], new Set([entryFile]))
  const tags: HtmlTagDescriptor[] = []
  for (const file of desktopFiles) {
    if (file === desktopRoot || !file.endsWith(JS_EXTENSION)) continue
    tags.push({
      tag: 'link',
      attrs: { rel: LINK_REL.ModulePreload, crossorigin: true, href: '/' + file },
    })
  }
  const latinFont = findLatinFontAsset(bundle)
  if (latinFont) {
    tags.push({
      tag: 'link',
      attrs: {
        rel: LINK_REL.Preload,
        as: PRELOAD_AS.Font,
        type: FONT_WOFF2_TYPE,
        crossorigin: true,
        href: '/' + latinFont,
      },
    })
  }
  return tags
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
      // Bootloader, Desktop, and Session each dominate their own static graphs independently;
      // Network -> Listener -> Boot execute sequentially after Session.
      const independentTags: HtmlTagDescriptor[] = INDEPENDENT_LOADS.map((owner) => ({
        tag: 'meta',
        attrs: {
          name: META_PREFIX + owner,
          content: requiredFiles(bundle, SOURCES[owner], new Set([chunk.fileName])),
        },
      }))
      const sessionLoaded = new Set([chunk.fileName])
      const sessionTags: HtmlTagDescriptor[] = SESSION_CHAIN.map((owner) => ({
        tag: 'meta',
        attrs: {
          name: META_PREFIX + owner,
          content: requiredFiles(bundle, SOURCES[owner], sessionLoaded),
        },
      }))
      const tags = independentTags.concat(sessionTags, preloadTags(bundle, chunk.fileName))
      const entry = '<script type="module"'
      if (!html.includes(entry)) throw new Error('Missing module script')
      const inline = await fallback()
      return { html: html.replace(entry, () => `<script>${inline}</script>\n    ${entry}`), tags }
    },
  }
}
