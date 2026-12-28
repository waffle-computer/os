import { HOST_INTERFACE, RELEASE_TAG, sha256Hex } from '../../../scripts/release-pin'
import {
  FASTFETCH,
  FASTFETCH_CONFIG_KEY,
  FASTFETCH_CONFIG_MOUNT,
  FASTFETCH_PROGRAM_PATH,
  type Image,
} from '../../../src/session/catalog'
import { makeUnit } from './payloads'
import { buildTar } from './python-archive'

export function fastfetchImage(text = '{"modules":["os"]}'): Image {
  const program = makeUnit(FASTFETCH, FASTFETCH, FASTFETCH_PROGRAM_PATH, [FASTFETCH_CONFIG_KEY])
  const { descriptor } = buildTar([['config.jsonc', text]], {
    family: FASTFETCH,
    name: 'config',
    mountPath: FASTFETCH_CONFIG_MOUNT,
  })
  const approvedMember = { bytes: Buffer.byteLength(text), sha256: sha256Hex(text) }
  return {
    id: descriptor.sha256,
    release: RELEASE_TAG,
    host: HOST_INTERFACE,
    units: [program.unit],
    urls: { [FASTFETCH]: program.url },
    payloads: { [FASTFETCH_CONFIG_KEY]: { ...descriptor, approvedMember } },
  }
}
