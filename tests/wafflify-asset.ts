import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { META_PREFIX, type Owner } from '../scripts/update-contract'
import { SystemLoad } from '../src/session/load'

/** The code that loads Wafflify is the only code that names its Wasm file. */
const WAFFLIFY_WASM = /\/wafflify-[\w-]{8}\.wasm\b/

/** The files that the built page in `dist` lists for one of its loads. */
export function requiredAssets(dist: string, owner: Owner): readonly string[] {
  const html = readFileSync(join(dist, 'index.html'), 'utf8')
  const declaration = new RegExp(`name="${META_PREFIX}${owner}" content="([^"]+)"`)
  const urls = html.match(declaration)?.[1]?.split(' ')
  if (!urls?.length) throw new Error(`Missing loader ${owner}`)
  return urls
}

/** The files of one load that load Wafflify, found by content: the bundler picks their names. */
export function wafflifyLoaders(dist: string, owner: Owner): readonly string[] {
  return requiredAssets(dist, owner).filter(
    (path) => path.endsWith('.js') && WAFFLIFY_WASM.test(readFileSync(join(dist, path), 'utf8')),
  )
}

/** The one file of the boot that loads Wafflify. */
export function wafflifyLoader(dist: string): string {
  const loaders = wafflifyLoaders(dist, SystemLoad.Boot)
  const [loader] = loaders
  if (!loader || loaders.length > 1) {
    throw new Error(
      `Expected one boot file to load Wafflify, found: ${loaders.join(' ') || 'none'}`,
    )
  }
  return loader
}
