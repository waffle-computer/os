import type { Rolldown } from 'vite'
import { SystemLoad } from '../src/session/load.ts'
import { PageLoad, type Owner } from './update-contract.ts'

/** The modules that each load imports. */
export const SOURCES: Record<Owner, readonly string[]> = {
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

export const RENDER_CODE = '/ghostty-webgpu/dist/render/'
/** The terminal opens without these: faster drawing, and ligatures, which the page leaves off. */
export const OPTIONAL_RENDER_CODE: readonly string[] = [
  RENDER_CODE + 'pixels/kernel.js',
  RENDER_CODE + 'pixels/stamp-target.js',
  RENDER_CODE + 'shared/ligatures/finder.js',
]

export function findEntryChunk(
  bundle: Rolldown.OutputBundle,
  source: string,
): Rolldown.OutputChunk {
  const root = Object.values(bundle).find(
    (item): item is Rolldown.OutputChunk =>
      item.type === 'chunk' && Boolean(item.facadeModuleId?.endsWith(source)),
  )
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
    for (const css of chunk.viteMetadata?.importedCss ?? []) files.add(css)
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
