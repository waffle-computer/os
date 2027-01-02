import { build, type HtmlTagDescriptor, type Plugin, type Rolldown } from 'vite'
import { SystemLoad } from '../src/session/load.ts'
import {
  collectRequiredFiles,
  EMULATOR,
  findAsset,
  OPTIONAL_RENDER_CODE,
  RENDER_CODE,
  SOURCES,
} from './bundle-graph.ts'
import { FIRST_FILES_ID } from '../src/early/contract.ts'
import {
  checkConsoleFiles,
  checkEntry,
  CONSOLE_GRAPH,
  consoleGraph,
  type ConsoleGraph,
  type WorkerGraph,
} from './console-graph.ts'
import { firstFiles } from './first-files.ts'
import { firstPrograms } from './program-assets.ts'
import { PageLoad, META_PREFIX, type Owner } from './update-contract.ts'

/** Files a load fetches by URL, by the names their package gives them. */
const FETCHED: Partial<Record<Owner, readonly string[]>> = {
  [PageLoad.TextTerminal]: EMULATOR,
  [PageLoad.DesktopTerminal]: EMULATOR,
}

/**
 * The page starts these separately. Within one, each load runs after the ones before it, so it lists
 * only the files they have not loaded.
 */
const LOAD_CHAINS: readonly (readonly Owner[])[] = [
  [PageLoad.Bootloader],
  [PageLoad.Page],
  [PageLoad.Console, PageLoad.TextTerminal],
  [PageLoad.Desktop, PageLoad.DesktopTerminal],
  [PageLoad.Presentation],
  [PageLoad.Session, SystemLoad.Network, SystemLoad.Boot],
]

const DESKTOP_ONLY = new Set<Owner>([
  PageLoad.Desktop,
  PageLoad.DesktopTerminal,
  PageLoad.Presentation,
])
const LATIN_FONT_ASSET = 'jetbrains-mono-latin-wght-normal.woff2'
const FONT_WOFF2_TYPE = 'font/woff2'
const LINK_REL_PRELOAD = 'preload'
const PRELOAD_AS_FONT = 'font'

/** A new version of the terminal can add a renderer, and its file has to be listed too. */
function checkRenderers(bundle: Rolldown.OutputBundle): void {
  const known = SOURCES[PageLoad.DesktopTerminal].concat(OPTIONAL_RENDER_CODE)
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
  graph: ConsoleGraph,
): HtmlTagDescriptor {
  const fetched = (FETCHED[owner] ?? []).map((name) => findAsset(bundle, name))
  const files = collectRequiredFiles(bundle, SOURCES[owner], loaded)
    .concat(fetched)
    .map((name) => '/' + name)
  if (!DESKTOP_ONLY.has(owner)) checkConsoleFiles(graph, files)
  return { tag: 'meta', attrs: { name: META_PREFIX + owner, content: files.join(' ') } }
}

/**
 * Preload only the primary Latin font face in parallel with the entry script.
 * Lazy JS and CSS chunks stay out of static HTML preloads so `?boot=menu` fetches no desktop or
 * session helpers. In every other start the entry asks for the files in `firstFilesTag`.
 */
function preloadTags(bundle: Rolldown.OutputBundle): HtmlTagDescriptor[] {
  const latinFont = findAsset(bundle, LATIN_FONT_ASSET)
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
  support: string,
  graph: ConsoleGraph,
): Promise<HtmlTagDescriptor> {
  const files = { ...firstFiles(bundle, entry, support), programs: await firstPrograms() }
  checkConsoleFiles(
    graph,
    files.terminal.concat(files.downloads, files.supportWorker, files.kernel, files.system),
  )
  return {
    tag: 'script',
    attrs: { type: 'application/json', id: FIRST_FILES_ID },
    children: JSON.stringify(files),
    injectTo: 'body',
  }
}

export function updateRecovery(workers: WorkerGraph): Plugin {
  let graph: ConsoleGraph | undefined
  return {
    name: 'waffle-update-recovery',
    apply: 'build',
    async transformIndexHtml(html, { bundle, chunk }) {
      if (!bundle || !chunk) throw new Error('No entry chunk')
      checkEntry(chunk)
      checkRenderers(bundle)
      const current = consoleGraph(bundle, chunk.fileName, workers)
      graph = current
      const required = LOAD_CHAINS.flatMap((owners) => {
        const loaded = new Set([chunk.fileName])
        return owners.map((owner) => requiredTag(bundle, owner, loaded, current))
      })
      const early = await firstFilesTag(bundle, chunk.fileName, workers.support, current)
      const tags = required.concat(preloadTags(bundle), early)
      const entry = '<script type="module"'
      if (!html.includes(entry)) throw new Error('Missing module script')
      const inline = await fallback()
      return { html: html.replace(entry, () => `<script>${inline}</script>\n    ${entry}`), tags }
    },
    generateBundle: {
      order: 'post',
      handler() {
        if (!graph) throw new Error('No Console graph')
        this.emitFile({ type: 'asset', fileName: CONSOLE_GRAPH, source: JSON.stringify(graph) })
      },
    },
  }
}
