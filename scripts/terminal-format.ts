import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EMULATOR } from './bundle-graph.ts'
import { sha256Hex } from './release-pin.ts'

export const GHOSTTY_PACKAGE = 'ghostty-webgpu'

const installed = (name: string) => fileURLToPath(import.meta.resolve(name))
const portable = (path: string) => path.split(sep).join('/')
const digest = (path: string) => sha256Hex(readFileSync(path))

/** The public exports are barrels. Include the compiled binding behind them, even when
 * a locally verified build has the same package version and both Wasm files are unchanged. */
export function terminalFormat(resolve = installed): string {
  const entry = resolve(GHOSTTY_PACKAGE)
  const dist = dirname(entry)
  const modules = readdirSync(dist, { encoding: 'utf8', recursive: true })
    .filter((name) => /\.[cm]?js$/.test(name))
    .map(portable)
  modules.sort()
  const entries = [entry, resolve(GHOSTTY_PACKAGE + '/core')].map((file) =>
    portable(relative(dist, file)),
  )
  for (const name of entries) {
    if (!modules.includes(name)) throw new Error('Missing terminal binding entry: ' + name)
  }
  const binding = modules.map((name) => [name, digest(join(dist, name))])
  const wasm = EMULATOR.map((name) => [name, digest(resolve(GHOSTTY_PACKAGE + '/' + name))])
  return sha256Hex(JSON.stringify({ entries, binding, wasm }))
}
