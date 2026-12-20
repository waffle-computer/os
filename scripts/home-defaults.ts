import assert from 'node:assert/strict'
import { gunzipSync } from 'node:zlib'
import { readDeterministicTarGzEntries } from '@waffle-os/runtime/tooling'
import { SKEL_MOUNT, type HomeDefault } from '../src/session/catalog.ts'
import {
  checkPayloadArtifact,
  fetchVerifiedBytes,
  RELEASE_BASE,
  sha256Hex,
  type CatalogFamily,
  type ProgramReleaseCatalog,
  type ReleaseFetch,
} from './release-pin.ts'

export const BTOP = 'btop'
export const HOME_DEFAULTS_PAYLOAD = 'home-defaults'
const FILENAME = `${BTOP}-${HOME_DEFAULTS_PAYLOAD}.tgz`
const PATH = '.config/btop/btop.conf'
const MEMBER_SHA256 = 'f7d0cb94999eeda3b9dda0775b1740d1462ec3d472948dfcb9ccaf1fa65a06eb'
const MEMBER_BYTES = 88
const TAR_BYTES = 2048

function readProfile(bytes: Uint8Array): HomeDefault {
  // The strict reader expands without a limit. Preflight the same private bytes with zlib.
  const tar = gunzipSync(bytes, { maxOutputLength: TAR_BYTES })
  assert.equal(tar.byteLength, TAR_BYTES, 'Unexpected expanded size')
  const { files, directories, symlinks } = readDeterministicTarGzEntries(bytes, FILENAME, false)
  assert.equal(directories.size + symlinks.size, 0, 'Unexpected non-file member')
  assert.equal(files.size, 1, 'Expected one profile')
  const profile = files.get(PATH)
  assert(profile, `Missing ${PATH}`)
  assert.equal(profile.byteLength, MEMBER_BYTES, 'Unexpected profile size')
  const text = new TextDecoder('utf-8', { fatal: true }).decode(profile)
  assert(profile.equals(Buffer.from(text)), 'Profile must round-trip through UTF-8')
  assert.equal(sha256Hex(profile), MEMBER_SHA256, 'Unapproved profile')
  return { path: PATH, text }
}

export async function buildHomeDefault(
  catalog: ProgramReleaseCatalog,
  family: CatalogFamily,
  fetchImpl?: ReleaseFetch,
): Promise<HomeDefault> {
  assert.equal(catalog.assetBase, RELEASE_BASE, 'Unexpected profile origin')
  assert.equal(family.name, BTOP)
  assert.equal(family.programs.length, 1, 'Expected exactly one btop program')
  const [program] = family.programs
  assert.equal(program?.id, BTOP, 'Unexpected btop program')
  assert.equal(program.wasm, `${BTOP}.wasm`, 'Unexpected btop executable')
  const [payload, ...others] = family.payloads
  assert(
    payload?.name === HOME_DEFAULTS_PAYLOAD && !others.length,
    `Expected only ${HOME_DEFAULTS_PAYLOAD}`,
  )
  assert.equal(payload.filename, FILENAME, 'Unexpected profile filename')
  assert.equal(payload.mountPath, SKEL_MOUNT, 'Unexpected profile base')
  checkPayloadArtifact(family, payload)
  const { compressedBytes, compressedSha256, tarBytes, payloadCount, payloadBytes } =
    payload.descriptor
  assert.equal(tarBytes, TAR_BYTES, 'Unexpected tar size')
  assert.equal(payloadCount, 1, 'Unexpected payload count')
  assert.equal(payloadBytes, MEMBER_BYTES, 'Unexpected payload size')
  const bytes = await fetchVerifiedBytes(
    RELEASE_BASE + FILENAME,
    compressedSha256,
    compressedBytes,
    fetchImpl,
  )
  assert.equal(bytes.byteLength, compressedBytes, 'Unexpected compressed size')
  return readProfile(bytes)
}
