import { manifest } from '../../../scripts/manifest'
import { sha256Hex } from '../../../scripts/release-pin'
import { encode } from '../../../src/session/disk'
import { fixture } from '../fixture'
import { buildTar, VALID_ENTRIES } from './python-archive'

const catalog = await manifest()
export const GREP = 'grep'
export const PROGRAM = '/usr/bin/grep'
export const ALIAS = '/bin/grep'
export const MOVED = 'home/user/search'
export const FAILED = 'data:,'
const { compressed, descriptor } = buildTar(VALID_ENTRIES)
export { descriptor }
export const archiveUrl =
  'data:application/gzip;base64,' + Buffer.from(compressed).toString('base64')

export function programs(...names: string[]) {
  const units = names.map((name) => {
    const source = catalog.units.find((unit) => unit.name === name)!
    const file = { ...source.file, bytes: name.length, sha256: sha256Hex(encode(name)) }
    return { ...source, file }
  })
  const urls = Object.fromEntries(names.map((name) => [name, 'data:,' + name]))
  return fixture({ ...catalog, units, urls, archive: descriptor, archiveUrl: FAILED })
}
