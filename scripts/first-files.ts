import type { Rolldown } from 'vite'
import type { EarlyFiles } from '../src/early/contract.ts'
import { SystemLoad } from '../src/session/load.ts'
import {
  collectRequiredFiles,
  DISPLAY,
  EMULATOR,
  findAsset,
  PIXELS,
  RENDERERS,
  RUNTIME,
  SOURCES,
} from './bundle-graph.ts'
import { PageLoad } from './update-contract.ts'

/** The kernel reports failures of its own script downloads through RuntimeFileError. */
const RUNTIME_IMPORTS = [
  'own/machine.ts',
  'api/rooted/start.ts',
  'api/later/code.ts',
  'own/late/names.ts',
  'own/directories.ts',
  'api/tabs/terminals/serving.ts',
].map((file) => RUNTIME + file)

const SYSTEM = SOURCES[PageLoad.Session].concat(
  SOURCES[SystemLoad.Network],
  SOURCES[SystemLoad.Boot],
  RUNTIME_IMPORTS,
)

const url = (name: string) => '/' + name

/** Vite owns stylesheets at the import that needs them. Only scripts can use modulepreload. */
export function firstFiles(
  bundle: Rolldown.OutputBundle,
  entry: string,
  supportWorker: string,
): Omit<EarlyFiles, 'programs'> {
  const loaded = new Set([entry])
  const collect = (sources: readonly string[], seen = loaded) =>
    collectRequiredFiles(bundle, sources, seen)
      .filter((file) => file.endsWith('.js'))
      .map(url)
  // The page is already loading. Neither target may be assumed or requested until selection.
  collect(SOURCES[PageLoad.Page])
  const terminal = collect(SOURCES[PageLoad.TextTerminal])
  const system = collect(SYSTEM)
  collect(SOURCES[PageLoad.Desktop].concat(SOURCES[PageLoad.Presentation]))
  const pixels = collect(PIXELS)
  const display = collect([DISPLAY])
  const renderers = Object.entries(RENDERERS).map(([name, sources]) => {
    return [name, collect(sources, new Set(loaded))] as const
  })
  return {
    terminal,
    desktop: { pixels, display, renderers: Object.fromEntries(renderers) },
    downloads: EMULATOR.map((name) => url(findAsset(bundle, name))),
    supportWorker: url(supportWorker),
    system,
    kernel: url(findAsset(bundle, 'kernel.wasm')),
  }
}
