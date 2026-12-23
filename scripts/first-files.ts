import type { Rolldown } from 'vite'
import { WorkerGroup, type EarlyFiles } from '../src/early/contract.ts'
import { SystemLoad } from '../src/session/load.ts'
import { collectRequiredFiles, findAsset, RENDER_CODE, SOURCES } from './bundle-graph.ts'
import { PageLoad } from './update-contract.ts'

/** What a terminal needs in every browser. It draws with the canvas until its GPU renderer is up. */
const TERMINAL: readonly string[] = SOURCES[PageLoad.Desktop].concat(
  RENDER_CODE + 'canvas/renderer.js',
  RENDER_CODE + 'pixels/kernel.js',
  RENDER_CODE + 'pixels/stamp-target.js',
)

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

/** The runtime's Workers that a boot starts, in that order. */
const WORKERS: Readonly<Record<WorkerGroup, readonly string[]>> = {
  [WorkerGroup.Storage]: ['support', 'opfs-io-worker', 'fs-worker'],
  [WorkerGroup.Processes]: ['process-owner-worker', 'notification-worker', 'preview1-worker'],
}

/** The runtime builds its Workers apart from the page, so only their file names say which is which. */
function findWorker(bundle: Rolldown.OutputBundle, name: string): string {
  const pattern = new RegExp(`^assets/${name}-[\\w-]+\\.js$`)
  const [file, other] = Object.keys(bundle).filter((path) => pattern.test(path))
  if (!file || other) throw new Error(`Expected one file for the Worker ${name}`)
  return file
}

const isStyle = (path: string) => path.endsWith('.css')
const isScript = (path: string) => !isStyle(path)
const url = (name: string) => '/' + name

/**
 * What the page loads before its first prompt, besides its own entry. Names and imports come from
 * the build. A browser test compares the list with what a first visit really asks for.
 */
export function firstFiles(
  bundle: Rolldown.OutputBundle,
  entry: string,
): Omit<EarlyFiles, 'programs'> {
  const loaded = new Set([entry])
  const collect = (sources: readonly string[], seen = loaded) =>
    collectRequiredFiles(bundle, sources, seen).map(url)
  const terminal = collect(TERMINAL)
  const renderers = Object.entries(RENDERERS).map(([name, sources]) => {
    return [name, collect(sources, new Set(loaded))] as const
  })
  const system = collect(SYSTEM)
  const workers = (group: WorkerGroup) =>
    WORKERS[group].map((name) => url(findWorker(bundle, name)))
  return {
    styles: terminal.filter(isStyle),
    terminal: terminal.filter(isScript),
    renderers: Object.fromEntries(renderers),
    fetched: [url(findAsset(bundle, 'canvas-compose.wasm'))],
    downloads: ['ghostty-vt.wasm', 'bridge.wasm'].map((name) => url(findAsset(bundle, name))),
    system,
    workers: {
      [WorkerGroup.Storage]: workers(WorkerGroup.Storage),
      [WorkerGroup.Processes]: workers(WorkerGroup.Processes),
    },
  }
}
