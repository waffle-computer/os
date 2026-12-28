import type { Rolldown } from 'vite'
import { SystemLoad } from '../src/session/load.ts'
import { PageLoad, type Owner } from './update-contract.ts'

export const DESKTOP_ENTRY = '/src/ui/desktop.ts'
export const PRESENTATION_ENTRY = '/src/desktop/host.ts'
export const RENDER_CODE = '/ghostty-webgpu/dist/render/'
export const CANVAS = RENDER_CODE + 'canvas/renderer.js'
export const PIXELS = [RENDER_CODE + 'pixels/kernel.js', RENDER_CODE + 'pixels/stamp-target.js']
export const RENDERERS = {
  webgl: [RENDER_CODE + 'webgl/renderer.js', RENDER_CODE + 'shared/fallback.js'],
  webgpu: [RENDER_CODE + 'webgpu/renderer.js'],
}
export const DESKTOP_RENDERERS = RENDERERS.webgl.concat(
  RENDERERS.webgpu,
  RENDER_CODE + 'dom/renderer.js',
)
export const EMULATOR = ['ghostty-vt.wasm', 'bridge.wasm']
export const RUNTIME = '/@waffle-os/runtime/kernel/page/'
export const DISPLAY = RUNTIME + 'api/windows/open.ts'

/** The modules that each load imports. */
export const SOURCES: Record<Owner, readonly string[]> = {
  [PageLoad.Bootloader]: ['/src/bootloader/bootloader.ts'],
  [PageLoad.Page]: ['/src/ui/page.ts'],
  [PageLoad.Console]: ['/src/ui/console.ts'],
  [PageLoad.Desktop]: [DESKTOP_ENTRY],
  [PageLoad.Presentation]: [PRESENTATION_ENTRY],
  [PageLoad.TextTerminal]: [CANVAS],
  // Which renderer opens depends on the browser, and each one can be the only one that works.
  [PageLoad.DesktopTerminal]: [CANVAS].concat(DESKTOP_RENDERERS),
  [PageLoad.Session]: ['/src/session/browser.ts'],
  [SystemLoad.Network]: ['/@waffle-os/runtime/kernel/page/api/network/start.ts'],
  [SystemLoad.Boot]: [
    '/@waffle-os/runtime/kernel/page/api/boot/system.ts',
    '/@waffle-os/runtime/kernel/page/own/terminals.ts',
    '/@waffle-os/runtime/kernel/page/own/first.ts',
  ],
}

/** The terminal opens without these: faster drawing, and ligatures, which the page leaves off. */
export const OPTIONAL_RENDER_CODE = PIXELS.concat(RENDER_CODE + 'shared/ligatures/finder.js')

export function findEntryChunk(
  bundle: Rolldown.OutputBundle,
  source: string,
): Rolldown.OutputChunk {
  // The runtime re-exports its machine from several lazy entries. Rolldown can put
  // that module in a shared chunk without giving it a facade of its own.
  const chunks = Object.values(bundle).filter((item) => item.type === 'chunk')
  const root =
    chunks.find((chunk) => chunk.facadeModuleId?.endsWith(source)) ??
    chunks.find((chunk) => chunk.moduleIds.some((id) => id.endsWith(source)))
  if (!root) throw new Error(`No lazy entry for ${source}`)
  return root
}

/** Follow static edges only. Optional accelerators and other dynamic imports prove nothing. */
export function collectRequiredFiles(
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
    for (const css of chunk.viteMetadata?.importedCss ?? []) {
      if (!loaded.has(css)) files.add(css)
    }
  }
  for (const source of sources) add(findEntryChunk(bundle, source).fileName)
  for (const file of files) loaded.add(file)
  return Array.from(files)
}

export function findAsset(bundle: Rolldown.OutputBundle, name: string): string {
  const asset = Object.values(bundle).find(
    (item) => item.type === 'asset' && item.names.includes(name),
  )
  if (!asset) throw new Error(`No asset for ${name}`)
  return asset.fileName
}
