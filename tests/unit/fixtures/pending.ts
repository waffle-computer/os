import { manifest } from '../../../scripts/manifest'
import { sha256Hex } from '../../../scripts/release-pin'
import { PYTHON_STDLIB_KEY, type Image } from '../../../src/session/catalog'
import { encode } from '../../../src/session/disk'
import { fixture } from '../fixture'
import { buildTar, PYTHON_ARGV0, VALID_ENTRIES } from './python-archive'

const catalog = await manifest()
export const GREP = 'grep'
export const PROGRAM = '/usr/bin/grep'
export const ALIAS = '/bin/grep'
export const MOVED = 'home/user/search'
export const FAILED = 'data:,'
const { descriptor, dataUrl: archiveUrl } = buildTar(VALID_ENTRIES)
export { archiveUrl, descriptor, PYTHON_ARGV0 }

export function setPayloadUrl(image: Image, key: string, url: string) {
  const target = image.payloads[key]
  if (!target) throw new Error('Missing payload ' + key)
  image.payloads = { ...image.payloads, [key]: { ...target, url } }
}

export function programs(...names: string[]) {
  const units = names.map((name) => {
    const source = catalog.units.find((unit) => unit.name === name)!
    const file = { ...source.file, bytes: name.length, sha256: sha256Hex(encode(name)) }
    return { ...source, file }
  })
  const urls = Object.fromEntries(names.map((name) => [name, 'data:,' + name]))
  return fixture({
    ...catalog,
    units,
    urls,
    payloads: { [PYTHON_STDLIB_KEY]: { ...descriptor, url: FAILED } },
  })
}
