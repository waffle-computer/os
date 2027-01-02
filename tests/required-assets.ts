import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { META_PREFIX, PageLoad, type Owner } from '../scripts/update-contract'
import { SystemLoad } from '../src/session/load'

/** The files that the built page in `dist` lists for one of its loads. */
export function requiredAssets(dist: string, owner: Owner): readonly string[] {
  const html = readFileSync(join(dist, 'index.html'), 'utf8')
  const declaration = new RegExp(`name="${META_PREFIX}${owner}" content="([^"]+)"`)
  const urls = html.match(declaration)?.[1]?.split(' ')
  if (!urls?.length) throw new Error(`Missing loader ${owner}`)
  return urls
}

/** The order in which a boot runs its loads. Only the boot menu needs the bootloader. */
const LOAD_ORDER: readonly Owner[] = [
  PageLoad.Page,
  PageLoad.Console,
  PageLoad.Desktop,
  PageLoad.Presentation,
  PageLoad.TextTerminal,
  PageLoad.DesktopTerminal,
  PageLoad.Session,
  SystemLoad.Network,
  SystemLoad.Boot,
  PageLoad.Bootloader,
]

/** What the first load that needs `path` lists. The page's entry is in no list: only itself. */
export function loaderAssets(dist: string, path: string): readonly string[] {
  const loads = LOAD_ORDER.map((owner) => requiredAssets(dist, owner))
  return loads.find((load) => load.includes(path)) ?? [path]
}

/**
 * A file that the network's entry imports and nothing before it loads. The bundler decides which
 * modules share a file, so this is found by its place in the graph.
 */
export function networkDependency(dist: string): string {
  const [entry, ...dependencies] = requiredAssets(dist, SystemLoad.Network)
  const page = LOAD_ORDER.slice(0, LOAD_ORDER.indexOf(PageLoad.Session))
    .concat(PageLoad.Bootloader)
    .flatMap((owner) => requiredAssets(dist, owner))
  const dependency = dependencies.find((path) => path.endsWith('.js') && !page.includes(path))
  if (!dependency) throw new Error(`The network's entry ${entry} imports no file of its own`)
  return dependency
}
