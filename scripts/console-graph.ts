import type { Rolldown } from 'vite'
import {
  DESKTOP_ENTRY,
  DESKTOP_RENDERERS,
  DISPLAY,
  EMULATOR,
  findAsset,
  PIXELS,
  PRESENTATION_ENTRY,
  RENDER_CODE,
  SOURCES,
} from './bundle-graph.ts'

export const CONSOLE_GRAPH = 'console-graph.json'
export interface ConsoleGraph {
  readonly allowed: readonly string[]
  readonly forbidden: readonly string[]
}

const PRESENTATION =
  /\/(?:src\/desktop|node_modules\/(?:@solidjs|solid-js|@kobalte|@lucide\/solid|@fontsource-variable\/geist))\//
const WINDOWING =
  /\/src\/(?:(?:wm|compositor)\/|session\/wayland\.|terminal\/picture\.|ui\/(?:desktop[.-]|system-log\.|terminals\.|(?:terminal|wayland)-transfer\.|shell\/(?:wm|desktop-[\w-]+|outputs|launcher|default-launcher|top-bar|card-look)\.))/
const DISPLAY_MODULE =
  /\/@waffle-os\/runtime\/(?:browser\/(?:display|gpu)\/|kernel\/(?:page\/api\/(?:windows\/|pixels\/start\.ts)|graphics\/(?:calls|connection|sleepers)\.ts))/
const RENDERER =
  /^(?:(?:webgl|webgpu|dom|shaders|pixels|shared\/(?:atlas|instances))\/|shared\/(?:fallback|frame-coordinator|font-identity)\.js)/

/**
 * Canvas needs GlyphWeight and the default theme. Its selector knows the compose URLs.
 * Keep the atlas, pixel targets and shaders out of shared chunks, even behind a Canvas facade.
 */
function desktopRenderer(id: string): boolean {
  const start = id.indexOf(RENDER_CODE)
  if (start < 0) return false
  const path = id.slice(start + RENDER_CODE.length)
  if (path === 'shared/atlas/types.js' || path === 'shared/instances/types.js') return false
  if (path === 'pixels/kernel-source.js') return false
  return RENDERER.test(path)
}

// Ghostty's selector and the kernel's Windows API are shared. Only their dynamic imports are optional.
const DEFERRED = [DESKTOP_ENTRY, PRESENTATION_ENTRY].concat(DISPLAY, DESKTOP_RENDERERS, PIXELS)
const LOAD_ENTRIES = Object.values(SOURCES).flat()
const BACKEND_ORDER = RENDER_CODE + 'shared/backend-order.js'

/** Until the user commits a choice the entry can compare platforms, but cannot load a terminal. */
function parserDependency(id: string): boolean {
  if (id.includes('/ghostty-webgpu/')) return !id.endsWith(BACKEND_ORDER)
  return id.includes('/@waffle-os/runtime/') || LOAD_ENTRIES.some((path) => id.endsWith(path))
}

export function checkEntry(chunk: Rolldown.OutputChunk): void {
  if (chunk.imports.length || chunk.viteMetadata?.importedCss.size)
    throw new Error('The parser must load only the entry and Latin font')
  const merged = chunk.moduleIds.find(parserDependency)
  if (merged) throw new Error('Lazy dependency bundled into the entry: ' + merged)
}

function windowModule(id: string): boolean {
  return PRESENTATION.test(id) || WINDOWING.test(id)
}

type Source = Pick<Rolldown.ModuleInfo, 'importedIds' | 'dynamicallyImportedIds'>
type Lookup = (id: string) => Source | null

/** Cut only the dynamic imports from main. A second edge to a target still counts. */
function reachable(entry: string, lookup: Lookup, omit: readonly string[]) {
  const page = new Set([entry])
  for (const id of page) {
    const info = lookup(id)
    if (!info) continue
    for (const path of info.importedIds) page.add(path)
    for (const path of info.dynamicallyImportedIds) {
      if (id === entry && omit.some((file) => path.endsWith(file))) continue
      page.add(path)
    }
  }
  return page
}

export function checkSources(entry: string, lookup: Lookup): void {
  const parser = new Set([entry])
  for (const id of parser) {
    if (parserDependency(id)) throw new Error('Static dependency of the entry: ' + id)
    for (const path of lookup(id)?.importedIds ?? []) parser.add(path)
  }
  for (const id of reachable(entry, lookup, [PRESENTATION_ENTRY])) {
    if (PRESENTATION.test(id)) throw new Error('Presentation dependency outside its target: ' + id)
  }
  for (const id of reachable(entry, lookup, [PRESENTATION_ENTRY, DESKTOP_ENTRY])) {
    if (windowModule(id)) throw new Error('Desktop dependency outside its target: ' + id)
  }
}

function checkModules(chunk: Rolldown.OutputChunk): void {
  const unexpected = chunk.moduleIds.find(
    (id) => windowModule(id) || DISPLAY_MODULE.test(id) || desktopRenderer(id),
  )
  if (unexpected) throw new Error(`Console chunk ${chunk.fileName} includes ${unexpected}`)
}

const SUPPORT = '/@waffle-os/runtime/browser/worker/support.ts'
const SHARED_WORKERS = [
  SUPPORT,
  '/@waffle-os/runtime/kernel/worker/worker.ts',
  '/@waffle-os/runtime/kernel/worker/admission/worker.ts',
  '/@waffle-os/runtime/kernel/lane/worker.ts',
  '/@waffle-os/runtime/kernel/lane/runner.ts',
  '/@waffle-os/runtime/kernel/page/disk-worker.ts',
]

/** Vite turns Worker chunks into anonymous assets. Retain each decision before it drops the IDs. */
export class WorkerGraph {
  readonly files = new Map<string, boolean>()
  #support?: string

  get support(): string {
    if (!this.#support) throw new Error('Missing runtime support Worker')
    return this.#support
  }

  record(bundle: Rolldown.OutputBundle): void {
    for (const chunk of Object.values(bundle)) {
      if (chunk.type === 'asset') {
        if (chunk.names.includes('exchange.wasm')) this.files.set(chunk.fileName, true)
        continue
      }
      const source = chunk.facadeModuleId
      const shared = chunk.isEntry && SHARED_WORKERS.some((path) => source?.endsWith(path))
      if (shared && chunk.imports.length) throw new Error('Split Worker startup: ' + source)
      if (shared) checkModules(chunk)
      if (shared && source?.endsWith(SUPPORT)) this.#support = chunk.fileName
      this.files.set(chunk.fileName, shared)
    }
  }
}

function consoleChunks(bundle: Rolldown.OutputBundle, entry: string): Set<string> {
  const scripts = new Set([entry])
  const styles = new Set<string>()
  for (const file of scripts) {
    const chunk = bundle[file]
    if (chunk?.type !== 'chunk') throw new Error('Missing page chunk ' + file)
    checkModules(chunk)
    for (const path of chunk.imports) scripts.add(path)
    for (const css of chunk.viteMetadata?.importedCss ?? []) styles.add(css)
    for (const path of chunk.dynamicImports) {
      const target = bundle[path]
      if (target?.type !== 'chunk') throw new Error('Missing lazy chunk ' + path)
      if (DEFERRED.some((id) => target.facadeModuleId?.endsWith(id))) continue
      scripts.add(path)
    }
  }
  return scripts.union(styles)
}

// CSS @imports are flattened before Rolldown sees them. Also check their resulting selectors.
const WINDOW_STYLES =
  /\.(?:waffle-desktop|wayland-|wos-(?:wm|win|launcher|top-|desktop-|system-log|popup-layer|ime-input|card-))/

function sharedAsset(item: Rolldown.OutputAsset, workers: WorkerGraph): boolean {
  const shared = workers.files.get(item.fileName)
  if (shared !== undefined) return shared
  if (item.fileName.endsWith('.js')) throw new Error('No Worker metadata for ' + item.fileName)
  return item.names.some((name) => name.startsWith('jetbrains-mono-') && name.endsWith('.woff2'))
}

/** Every generated asset has exactly one verdict. Only reachable code, its CSS and known
 * downloads are admitted. Referenced URLs alone prove nothing: even the text VT knows compose URLs. */
export function consoleGraph(
  bundle: Rolldown.OutputBundle,
  entry: string,
  workers: WorkerGraph,
): ConsoleGraph {
  const shared = consoleChunks(bundle, entry)
  for (const name of EMULATOR.concat('wafflify.wasm', 'kernel.wasm', 'kernel-lanes.wasm'))
    shared.add(findAsset(bundle, name))
  const allowed: string[] = []
  const forbidden: string[] = []
  for (const item of Object.values(bundle)) {
    const file = item.fileName
    if (!file.startsWith('assets/')) continue
    if (item.type === 'asset' && sharedAsset(item, workers)) shared.add(file)
    if (
      item.type === 'asset' &&
      shared.has(file) &&
      file.endsWith('.css') &&
      WINDOW_STYLES.test(String(item.source))
    ) {
      throw new Error('Desktop styles in Console stylesheet ' + file)
    }
    const list = shared.has(file) ? allowed : forbidden
    list.push('/' + file)
  }
  allowed.sort()
  forbidden.sort()
  return { allowed, forbidden }
}

export function checkConsoleFiles(graph: ConsoleGraph, files: readonly string[]): void {
  const unexpected = files.find((file) => !graph.allowed.includes(file))
  if (unexpected) throw new Error('Unexpected Console download: ' + unexpected)
}
