import { resolve } from 'node:path'
import { build, type HtmlTagDescriptor, type Plugin, type Rolldown } from 'vite'
import { SystemLoad } from '../src/session/load.ts'
import {
  collectRequiredFiles,
  findAsset,
  OPTIONAL_RENDER_CODE,
  RENDER_CODE,
  SOURCES,
} from './bundle-graph.ts'
import { firstFiles } from './first-files.ts'
import { firstPrograms } from './program-assets.ts'
import { PageLoad, META_PREFIX, type Owner } from './update-contract.ts'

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
 * session helpers. The page's inline script asks for them in every other start.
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

const BACKENDS_MODULE = 'virtual:terminal-backends'
/** The terminal's own rule for the renderer it tries first. */
const BACKENDS_SOURCE = 'node_modules/ghostty-webgpu/dist/render/shared/backend-order.js'

/** Compile an inline script separately so it can run before any external script. */
async function inlineScript(entry: string, define: Record<string, string> = {}): Promise<string> {
  const output = await build({
    configFile: false,
    logLevel: 'silent',
    define,
    resolve: { alias: { [BACKENDS_MODULE]: resolve(BACKENDS_SOURCE) } },
    build: {
      write: false,
      lib: { entry, formats: ['iife'], name: 'entry' },
    },
  })
  const result = Array.isArray(output) ? output[0] : output
  if (!result || !('output' in result)) throw new Error(`Missing inline script ${entry}`)
  return result.output[0].code
}

/** The first files are named after the entry, which has to arrive before them, and before the styles. */
async function inlineScripts(html: string, bundle: Rolldown.OutputBundle, entry: string) {
  const files = { ...firstFiles(bundle, entry), programs: await firstPrograms() }
  const [recovery, early] = await Promise.all([
    inlineScript('src/update/entry.ts'),
    inlineScript('src/bootloader/first-files.ts', { EARLY_FILES: JSON.stringify(files) }),
  ])
  const tag = /<script type="module"[^>]*><\/script>/
  if (!tag.test(html)) throw new Error('Missing module script')
  return html.replace(
    tag,
    (script) => `<script>${recovery}</script>\n    ${script}\n    <script>${early}</script>`,
  )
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
      return { html: await inlineScripts(html, bundle, chunk.fileName), tags }
    },
  }
}
