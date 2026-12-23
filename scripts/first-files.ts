import type { Rolldown } from 'vite'
import type { EarlyFiles } from '../src/early/contract.ts'
import { SystemLoad } from '../src/session/load.ts'
import { collectRequiredFiles, findAsset, RENDER_CODE, SOURCES } from './bundle-graph.ts'
import { PageLoad } from './update-contract.ts'

/** What a terminal needs in every browser. It draws with the canvas until its GPU renderer is up. */
const TERMINAL: readonly string[] = [
  RENDER_CODE + 'canvas/renderer.js',
  RENDER_CODE + 'pixels/kernel.js',
  RENDER_CODE + 'pixels/stamp-target.js',
]

/** What the terminal loads for the GPU renderer it tries first. */
const RENDERERS = {
  webgl: [RENDER_CODE + 'webgl/renderer.js', RENDER_CODE + 'shared/fallback.js'],
  webgpu: [RENDER_CODE + 'webgpu/renderer.js'],
} as const

const RUNTIME = '/@waffle-os/runtime/'
/** Imports of the runtime on the way to the first prompt. No failure of these proves an update. */
const RUNTIME_IMPORTS: readonly string[] = [
  'vfs/ownership/page-lifecycle.ts',
  'vfs/ownership/presence-views.ts',
  'vfs/ownership/view-registry.ts',
  'interrupt/loader-internal.ts',
  'interrupt/continuation-admission.ts',
  'browser/display/owner.ts',
  'browser/process-broker/continuation/launch.ts',
  'browser/process-broker/continuation/snapshot.ts',
].map((file) => RUNTIME + file)

const SYSTEM: readonly string[] = SOURCES[PageLoad.Session].concat(
  SOURCES[SystemLoad.Network],
  SOURCES[SystemLoad.Listener],
  SOURCES[SystemLoad.Boot],
  RUNTIME_IMPORTS,
)

/** The runtime builds its Workers apart from the page, so only a file's name says which one it is. */
export function findWorker(bundle: Rolldown.OutputBundle, name: string): string {
  const pattern = new RegExp(`^assets/${name}-[\\w-]+\\.js$`)
  const [file, other] = Object.keys(bundle).filter((path) => pattern.test(path))
  if (!file || other) throw new Error(`Expected one file for the Worker ${name}`)
  return file
}

const url = (name: string) => '/' + name

/**
 * What the page loads before its first prompt, besides its entry and what that imports. Names and
 * imports come from the build. A browser test compares the list with what a first visit asks for.
 */
export function firstFiles(
  bundle: Rolldown.OutputBundle,
  entry: string,
): Omit<EarlyFiles, 'programs'> {
  const loaded = new Set([entry])
  const collect = (sources: readonly string[], seen = loaded) =>
    collectRequiredFiles(bundle, sources, seen).map(url)
  // The entry imports the desktop first of all.
  collect(SOURCES[PageLoad.Desktop])
  const terminal = collect(TERMINAL)
  const renderers = Object.entries(RENDERERS).map(([name, sources]) => {
    return [name, collect(sources, new Set(loaded))] as const
  })
  const system = collect(SYSTEM)
  return {
    terminal,
    renderers: Object.fromEntries(renderers),
    downloads: ['ghostty-vt.wasm', 'bridge.wasm'].map((name) => url(findAsset(bundle, name))),
    supportWorker: url(findWorker(bundle, 'support')),
    system,
  }
}
