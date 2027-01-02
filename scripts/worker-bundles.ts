import { readFileSync } from 'node:fs'
import type { Plugin, Rolldown } from 'vite'

const PROGRAM = '/@waffle-os/runtime/kernel/worker/worker.ts'
const ADMIT = '/@waffle-os/runtime/kernel/worker/admission/admit.ts'
const EXCHANGE = '/@waffle-os/runtime/kernel/shared-memory/exchange/exchange.ts'
// Vite emits this stub for the file loader's Node-only filesystem import.
const BROWSER_EXTERNAL = '__vite-browser-external'
const CALLS = '/@waffle-os/runtime/kernel/graphics/calls.ts'
const GRAPHICS = /\/@waffle-os\/runtime\/(?:kernel\/graphics|browser\/(?:display|gpu))\//
const UTILITIES =
  /\/@waffle-os\/runtime\/(?:proc\/intrinsics(?:\/[^/]+)?|core\/control\/errno)\.ts$/
const CLIENT = '?graphics-client'

/** A command must start with one script. WebKit can run its entry again on a back-import. */
function checkProgram(bundle: Rolldown.OutputBundle): void {
  const chunks = Object.values(bundle).filter((file) => file.type === 'chunk')
  const worker = chunks.find((chunk) => chunk.isEntry)
  const calls = chunks.find((chunk) => chunk.facadeModuleId?.endsWith(CALLS))
  if (!worker || worker.imports.length || worker.exports.length)
    throw new Error('The program Worker must start without imports or exports')
  if (!calls || worker.dynamicImports.length !== 1 || worker.dynamicImports[0] !== calls.fileName)
    throw new Error('Only graphics calls may load on demand in the program Worker')
  if (calls.imports.length || calls.dynamicImports.length)
    throw new Error('The graphics client must load without importing other scripts')
}

/** Vite creates one plugin per Worker. Keep Waffle's settings for adapters and all other entries. */
export function workerBundles(onBundle: (bundle: Rolldown.OutputBundle) => void): Plugin {
  let program = false
  return {
    name: 'waffle-os-worker-bundles',
    enforce: 'post',
    options(options) {
      program = typeof options.input === 'string' && options.input.endsWith(PROGRAM)
      if (program) return { ...options, preserveEntrySignatures: false }
    },
    outputOptions(options) {
      if (!program) return
      // The admitter, shared mapping code and Vite's stub all import Worker helpers.
      const test = (id: string) =>
        id === BROWSER_EXTERNAL ||
        id.endsWith(PROGRAM) ||
        id.endsWith(ADMIT) ||
        id.endsWith(EXCHANGE)
      return { ...options, codeSplitting: { groups: [{ name: 'worker', test }] } }
    },
    // Give the lazy client its own copies of the utility imports it shares with the Worker.
    // Otherwise Rolldown exports them from the entry and the client imports the Worker.
    resolveId: {
      order: 'pre',
      async handler(source, importer) {
        if (!program || !importer || !(GRAPHICS.test(importer) || importer.endsWith(CLIENT))) return
        const dependency = await this.resolve(source, importer)
        if (!dependency || !UTILITIES.test(dependency.id)) return
        return { ...dependency, id: dependency.id + CLIENT }
      },
    },
    generateBundle(_, bundle) {
      if (program) checkProgram(bundle)
      onBundle(bundle)
    },
  }
}

const DEV_IMPORTERS = new Map([
  ['ghostty-webgpu', '/src/terminal/'],
  ['@waffle-os/runtime', '/src/session/'],
])
const DEV_ENTRY = '\0waffle-os:dev-entry:'

/** Vite's dependency version belongs to the module ID, never to the filename on disk. */
async function parseSource(id: string) {
  const { parseSync } = await import('oxc-parser')
  const file = id.replace(/[?#].*$/, '')
  return parseSync(file, readFileSync(file, 'utf8'))
}

/** Vite serves these two package roots without tree shaking. Read their public re-exports,
 * keeping only the names the application imports. Never bypass an initializer. */
export function devEntries(): Plugin {
  const modules = new Map<string, string>()
  return {
    name: 'waffle-os-dev-entries',
    apply: 'serve',
    enforce: 'pre',
    async resolveId(source, importer) {
      const directory = DEV_IMPORTERS.get(source)
      if (!directory || !importer?.includes(directory)) return
      const root = await this.resolve(source, importer)
      if (root?.moduleSideEffects !== false)
        throw new Error('Expected a side-effect-free package entry for ' + source)
      const app = await parseSource(importer)
      const imports = app.module.staticImports
        .filter((item) => item.moduleRequest.value === source)
        .flatMap((item) => item.entries)
        .filter((entry) => !entry.isType)
      const names = new Set(imports.map((entry) => entry.importName.name))
      if (!names.size || app.errors.length) throw new Error('Expected named imports in ' + importer)
      const id = DEV_ENTRY + source + ':' + Array.from(names).join(',')
      if (modules.has(id)) return id
      const barrel = await parseSource(root.id)
      const exports = barrel.module.staticExports.flatMap((item) => item.entries)
      if (barrel.errors.length || !barrel.program.body.every(isReexport))
        throw new Error('Expected a re-export entry in ' + root.id)
      const lines: string[] = []
      for (const name of names) {
        const entry = exports.find((item) => !item.isType && item.exportName.name === name)
        if (!name || !entry?.moduleRequest || !entry.importName.name)
          throw new Error('Expected a named re-export from ' + source + ' for ' + name)
        const target = await this.resolve(entry.moduleRequest.value, root.id)
        if (!target) throw new Error('Missing source for ' + name)
        lines.push(
          `export { ${entry.importName.name} as ${name} } from ${JSON.stringify(target.id)}`,
        )
      }
      modules.set(id, lines.join('\n'))
      return id
    },
    load(id) {
      return modules.get(id)
    },
  }
}

function isReexport(statement: import('oxc-parser').Statement): boolean {
  if (statement.type === 'ExportAllDeclaration') return true
  return statement.type === 'ExportNamedDeclaration' && statement.source !== null
}
