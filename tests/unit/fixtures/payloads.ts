import { HOST_INTERFACE, RELEASE_TAG, sha256Hex } from '../../../scripts/release-pin'
import {
  Mode,
  PYTHON,
  PYTHON_STDLIB_KEY,
  type Image,
  type Unit,
} from '../../../src/session/catalog'
import { encode } from '../../../src/session/disk'
import { buildTar, PYTHON_PATH, VALID_ENTRIES } from './python-archive'
import { receipt } from './receipt'

export const BLENDER = 'blender'
export const BLENDER_RESOURCES_KEY = 'blender/resources'
export const BLENDER_MOUNT = '/usr/share/blender/5.2'
export const BLENDER_CONFIG_REL = 'datafiles/colormanagement/config.ocio'
export const BLENDER_CONFIG_PATH = `${BLENDER_MOUNT}/${BLENDER_CONFIG_REL}`
export const BLENDER_SCRIPT_REL = 'scripts/startup/init.py'
export const BLENDER_ENTRIES: readonly (readonly [string, string])[] = [
  [BLENDER_CONFIG_REL, 'ocio_profile_version: 2\n'],
  [BLENDER_SCRIPT_REL, 'print("blender ready")\n'],
]

export function makeUnit(
  name: string,
  family: string,
  path: string,
  payloads: readonly string[],
  aliases: readonly string[] = [],
): { readonly unit: Unit; readonly bytes: Uint8Array; readonly url: string } {
  const bytes = encode(name + '-binary-bytes')
  const sha256 = sha256Hex(bytes)
  return {
    bytes,
    url: 'data:application/wasm;base64,' + Buffer.from(bytes).toString('base64'),
    unit: {
      name,
      family,
      base: false,
      file: { path, mode: Mode.Executable, bytes: bytes.byteLength, sha256 },
      links: aliases.map((alias) => ({ path: alias, target: path })),
      payloads,
      receipt: receipt({ bytes: bytes.length, sha256 }),
    },
  }
}

export function dualFamilyImage(options: {
  readonly id: string
  readonly stdlibEntries?: readonly (readonly [string, string])[]
  readonly blenderEntries?: readonly (readonly [string, string])[]
  readonly stdlibUrl?: string
  readonly blenderResourcesUrl?: string
  readonly pythonUrl?: string
  readonly blenderUrl?: string
}) {
  const stdlib = buildTar(options.stdlibEntries ?? VALID_ENTRIES)
  const resources = buildTar(options.blenderEntries ?? BLENDER_ENTRIES, {
    family: BLENDER,
    name: 'resources',
    mountPath: BLENDER_MOUNT,
  })
  const py = makeUnit(
    PYTHON,
    PYTHON,
    PYTHON_PATH,
    [PYTHON_STDLIB_KEY],
    ['/usr/bin/python3', '/bin/python3'],
  )
  const bl = makeUnit(
    BLENDER,
    BLENDER,
    '/usr/bin/blender',
    [BLENDER_RESOURCES_KEY, PYTHON_STDLIB_KEY],
    ['/bin/blender'],
  )
  const image: Image = {
    id: options.id.repeat(64),
    release: RELEASE_TAG,
    host: HOST_INTERFACE,
    units: [py.unit, bl.unit],
    urls: {
      [PYTHON]: options.pythonUrl ?? py.url,
      [BLENDER]: options.blenderUrl ?? bl.url,
    },
    payloads: {
      [PYTHON_STDLIB_KEY]: { ...stdlib.descriptor, url: options.stdlibUrl ?? stdlib.dataUrl },
      [BLENDER_RESOURCES_KEY]: {
        ...resources.descriptor,
        url: options.blenderResourcesUrl ?? resources.dataUrl,
      },
    },
  }
  return { image, stdlib, resources, py, bl }
}
