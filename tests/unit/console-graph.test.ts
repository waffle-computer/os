import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import type { Rolldown } from 'vite'
import { collectRequiredFiles, DESKTOP_ENTRY, PRESENTATION_ENTRY } from '../../scripts/bundle-graph'
import {
  checkConsoleFiles,
  checkEntry,
  checkSources,
  consoleGraph,
  WorkerGraph,
} from '../../scripts/console-graph'

const MAIN = '/src/main.ts'
const PAGE = '/src/ui/page.ts'
const TEXT = '/src/ui/console.ts'
const WINDOW = '/src/wm/engine/engine.ts'
const SOLID = '/node_modules/solid-js/index.js'
const RUNTIME = '/node_modules/@waffle-os/runtime/'
const RENDER = '/node_modules/ghostty-webgpu/dist/render/'
const GPU = RUNTIME + 'kernel/graphics/calls.ts'
const PROGRAM = RUNTIME + 'kernel/worker/worker.ts'
const SUPPORT = RUNTIME + 'browser/worker/support.ts'
const CSS = 'assets/a.css'
const ENTRY = 'assets/a.js'
const TARGET = 'assets/b.js'
const EXTRA = 'assets/c.js'
const DESKTOP = 'assets/d.js'
const WORKER = 'assets/worker-only-name.js'
const EXCHANGE = 'assets/exchange-hash.wasm'
const GRAPHICS = 'assets/worker-indistinguishable.js'

test('the backend preference used by early timing has no renderer dependency in development', () => {
  const source = readFileSync(
    'node_modules/ghostty-webgpu/dist/render/shared/backend-order.js',
    'utf8',
  )
  expect(new Bun.Transpiler({ loader: 'js' }).scan(source).imports).toEqual([])
})

const imports = (importedIds: string[], dynamicallyImportedIds: string[] = []) => ({
  importedIds,
  dynamicallyImportedIds,
})

test('only main may cross the two dynamic Desktop boundaries and only the presentation reaches Solid', () => {
  const graph = new Map([
    [MAIN, imports([], [PAGE, TEXT, DESKTOP_ENTRY, PRESENTATION_ENTRY])],
    [DESKTOP_ENTRY, imports([WINDOW])],
    [PRESENTATION_ENTRY, imports([SOLID])],
  ])
  const check = () => checkSources(MAIN, (id) => graph.get(id) ?? null)
  expect(check).not.toThrow()
  graph.set(DESKTOP_ENTRY, imports([SOLID]))
  expect(check).toThrow(SOLID)
  graph.set(DESKTOP_ENTRY, imports([WINDOW]))
  graph.set(TEXT, imports([], [DESKTOP_ENTRY]))
  expect(check).toThrow(DESKTOP_ENTRY)
  graph.set(TEXT, imports([WINDOW]))
  expect(check).toThrow(WINDOW)
  graph.delete(TEXT)
  graph.set(MAIN, imports([DESKTOP_ENTRY]))
  expect(check).toThrow(DESKTOP_ENTRY)
})

function script(
  fileName: string,
  facadeModuleId: string,
  parts: Partial<Rolldown.OutputChunk> = {},
) {
  return {
    type: 'chunk',
    isEntry: false,
    isDynamicEntry: false,
    fileName,
    facadeModuleId,
    moduleIds: [facadeModuleId],
    imports: [],
    dynamicImports: [],
    ...parts,
  } as Rolldown.OutputChunk
}

function asset(fileName: string, name = fileName, source = '') {
  return { type: 'asset', fileName, names: [name], source } as Rolldown.OutputAsset
}

test('neither static imports nor bundling can fold target code into the parser entry', () => {
  const order = '/node_modules/ghostty-webgpu/dist/render/shared/backend-order.js'
  const graph = new Map([[MAIN, imports([order], [PAGE, TEXT])]])
  const check = () => checkSources(MAIN, (id) => graph.get(id) ?? null)
  expect(check).not.toThrow()
  graph.set(order, imports(['/node_modules/ghostty-webgpu/dist/dom/terminal.js']))
  expect(check).toThrow('terminal.js')
  expect(() => checkEntry(script(ENTRY, MAIN, { moduleIds: [MAIN, PAGE] }))).toThrow(PAGE)
  expect(() => checkEntry(script(ENTRY, MAIN, { imports: [TARGET] }))).toThrow('parser')
})

function fixture() {
  const workers = new WorkerGraph()
  workers.record({
    [WORKER]: script(WORKER, PROGRAM, { isEntry: true, dynamicImports: [GRAPHICS] }),
    [GRAPHICS]: script(GRAPHICS, GPU, { isDynamicEntry: true }),
    [EXCHANGE]: asset(EXCHANGE, 'exchange.wasm'),
  })
  const sheet = { __modules: {}, importedCss: new Set([CSS]), importedAssets: new Set<string>() }
  const bundle: Rolldown.OutputBundle = {
    [ENTRY]: script(ENTRY, MAIN, { dynamicImports: [TARGET, DESKTOP] }),
    [TARGET]: script(TARGET, TEXT, { imports: [EXTRA], viteMetadata: sheet }),
    [EXTRA]: script(EXTRA, PAGE, { viteMetadata: sheet }),
    [DESKTOP]: script(DESKTOP, DESKTOP_ENTRY, { imports: [EXTRA] }),
    [WORKER]: asset(WORKER),
    [GRAPHICS]: asset(GRAPHICS),
    [EXCHANGE]: asset(EXCHANGE),
    [CSS]: asset(CSS),
  }
  for (const name of [
    'ghostty-vt',
    'bridge',
    'wafflify',
    'kernel',
    'kernel-lanes',
    'canvas-compose',
  ]) {
    const file = 'assets/' + name + '-hash.wasm'
    bundle[file] = asset(file, name + '.wasm')
  }
  return { bundle, workers, build: () => consoleGraph(bundle, ENTRY, workers) }
}

test('Worker chunks and Wasm have exact URL ownership even when names coincide', () => {
  const { build, workers } = fixture()
  const graph = build()
  expect(graph.allowed).toContain('/' + WORKER)
  expect(graph.allowed).toContain('/' + EXTRA)
  expect(graph.allowed).toContain('/' + CSS)
  expect(graph.allowed).toContain('/assets/kernel-hash.wasm')
  expect(graph.allowed).toContain('/' + EXCHANGE)
  expect(graph.forbidden).toEqual([
    '/assets/canvas-compose-hash.wasm',
    '/' + DESKTOP,
    '/' + GRAPHICS,
  ])
  expect(() => checkConsoleFiles(graph, ['/' + GRAPHICS])).toThrow(GRAPHICS)
  expect(() => checkConsoleFiles(graph, ['/assets/unlisted.js'])).toThrow()
  expect(() =>
    workers.record({
      [WORKER]: script(WORKER, PROGRAM, { isEntry: true, moduleIds: [PROGRAM, GPU] }),
    }),
  ).toThrow(GPU)
  workers.record({ [EXTRA]: script(EXTRA, SUPPORT, { isEntry: true }) })
  expect(workers.support).toBe(EXTRA)
})

test.each([
  WINDOW,
  SOLID,
  '/src/compositor/host.ts',
  '/src/session/wayland.ts',
  '/src/terminal/picture.ts',
  '/src/ui/desktop.css',
  RUNTIME + 'kernel/page/api/windows/open.ts',
  RUNTIME + 'kernel/page/api/pixels/start.ts',
  RUNTIME + 'kernel/graphics/connection.ts',
  RUNTIME + 'kernel/graphics/sleepers.ts',
  RUNTIME + 'browser/display/protocol.ts',
  RUNTIME + 'browser/gpu/transport.ts',
  RENDER + 'webgpu/renderer.js',
  RENDER + 'webgl/renderer.js',
  RENDER + 'pixels/kernel.js',
  RENDER + 'pixels/stamp-target.js',
  RENDER + 'shaders/webgl.js',
  RENDER + 'shaders/glyph.wgsl.js',
  RENDER + 'shared/instances/upload-ranges.js',
  RENDER + 'shared/atlas/canvas-rasterizer.js',
  RENDER + 'shared/frame-coordinator.js',
  RENDER + 'shared/font-identity.js',
])('production rejects a shared chunk containing %s, regardless of facade or file name', (id) => {
  const { bundle, build } = fixture()
  bundle[EXTRA] = script(EXTRA, PAGE, { moduleIds: [PAGE, id] })
  expect(build).toThrow(id)
})

test('Canvas row helpers and the kernel dispatch tables remain usable by Console', () => {
  const { bundle, build, workers } = fixture()
  const dispatch = ['imports', 'install', 'messages', 'questions'].map(
    (file) => RUNTIME + 'kernel/graphics/' + file + '.ts',
  )
  workers.record({
    [WORKER]: script(WORKER, PROGRAM, {
      isEntry: true,
      moduleIds: dispatch.concat(PROGRAM, RUNTIME + 'kernel/worker/admission/office.ts'),
      dynamicImports: [GRAPHICS],
    }),
  })
  const canvas = RENDER + 'canvas/renderer.js'
  bundle[EXTRA] = script(EXTRA, canvas, {
    moduleIds: dispatch.concat(
      RUNTIME + 'kernel/page/api/windows.ts',
      canvas,
      RENDER + 'shared/row-renderer.js',
      RENDER + 'shared/gpu-frame.js',
      RENDER + 'shared/atlas/types.js',
      RENDER + 'shared/instances/types.js',
      RENDER + 'pixels/kernel-source.js',
    ),
  })
  const graph = build()
  expect(graph.allowed).toContain('/' + WORKER)
  expect(graph.allowed).toContain('/' + EXTRA)
  expect(graph.forbidden).toContain('/' + GRAPHICS)
})

test('a static edge into a dynamic target and flattened Desktop CSS both fail the build', () => {
  const { bundle, build } = fixture()
  bundle[EXTRA] = script(EXTRA, PAGE, { imports: [DESKTOP] })
  expect(build).toThrow(DESKTOP_ENTRY)
  bundle[EXTRA] = script(EXTRA, PAGE)
  bundle[CSS] = asset(CSS, CSS, '.wos-wm{display:block}')
  expect(build).toThrow(CSS)
})

test('static imports and CSS deduplicate within a load chain and remain owned in other chains', () => {
  const { bundle } = fixture()
  const loaded = new Set<string>()
  expect(collectRequiredFiles(bundle, [PAGE], loaded)).toEqual([EXTRA, CSS])
  expect(collectRequiredFiles(bundle, [TEXT], loaded)).toEqual([TARGET])
  expect(collectRequiredFiles(bundle, [TEXT], new Set())).toEqual([TARGET, EXTRA, CSS])
})
