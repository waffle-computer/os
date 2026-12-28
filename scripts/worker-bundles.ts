import type { Plugin, Rolldown } from 'vite'

const PROGRAM = '/@waffle-os/runtime/kernel/worker/worker.ts'
const ADMIT = '/@waffle-os/runtime/kernel/worker/admission/admit.ts'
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
      // An unchecked program needs the admitter, which must not import back from the Worker.
      const test = (id: string) => id.endsWith(PROGRAM) || id.endsWith(ADMIT)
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

const DOM_ENTRY = '\0waffle-os-ghostty-dom'

/** Unbundled ESM fetches every re-export from Ghostty's root, including its WebGPU renderer. */
export function ghosttyDev(): Plugin {
  return {
    name: 'waffle-os-ghostty-dom',
    apply: 'serve',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source === 'ghostty-webgpu' && importer?.includes('/src/terminal/')) return DOM_ENTRY
    },
    load(id) {
      if (id !== DOM_ENTRY) return
      return `
        export { Terminal } from '/node_modules/ghostty-webgpu/dist/dom/terminal.js'
        export { fitTerminalFont } from '/node_modules/ghostty-webgpu/dist/dom/fit.js'
        export { keyLetter } from '/node_modules/ghostty-webgpu/dist/dom/option-as-alt.js'
        export { terminalKeyCode } from '/node_modules/ghostty-webgpu/dist/dom/numpad-codes.js'
      `
    },
  }
}
