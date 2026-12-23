import { build, type HtmlTagDescriptor, type Plugin, type Rolldown } from 'vite'
import { SystemLoad } from '../src/session/load.ts'
import {
  collectRequiredFiles,
  findAsset,
  OPTIONAL_RENDER_CODE,
  RENDER_CODE,
  SOURCES,
} from './bundle-graph.ts'
import { FIRST_FILES_ID } from '../src/early/contract.ts'
import { findWorker, firstFiles } from './first-files.ts'
import { firstPrograms } from './program-assets.ts'
import { BOOT_WORKERS, PageLoad, META_PREFIX, type Owner } from './update-contract.ts'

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

/** The Workers that a console needs, up to its first command. */
const WORKERS: readonly string[] = [
  'support',
  'opfs-io-worker',
  'fs-worker',
  'process-owner-worker',
  'notification-worker',
  'preview1-worker',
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

function workersTag(bundle: Rolldown.OutputBundle): HtmlTagDescriptor {
  const content = WORKERS.map((name) => '/' + findWorker(bundle, name)).join(' ')
  return { tag: 'meta', attrs: { name: META_PREFIX + BOOT_WORKERS, content } }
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
 * session helpers. In every other start the entry asks for the files in `firstFilesTag`.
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

/** The files that the entry asks for besides its own import. They are named after the entry. */
async function firstFilesTag(
  bundle: Rolldown.OutputBundle,
  entry: string,
): Promise<HtmlTagDescriptor> {
  const files = { ...firstFiles(bundle, entry), programs: await firstPrograms() }
  return {
    tag: 'script',
    attrs: { type: 'application/json', id: FIRST_FILES_ID },
    children: JSON.stringify(files),
    injectTo: 'body',
  }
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
      const tags = required.concat(
        workersTag(bundle),
        preloadTags(bundle),
        await firstFilesTag(bundle, chunk.fileName),
      )
      const entry = '<script type="module"'
      if (!html.includes(entry)) throw new Error('Missing module script')
      const inline = await fallback()
      return { html: html.replace(entry, () => `<script>${inline}</script>\n    ${entry}`), tags }
    },
  }
}
