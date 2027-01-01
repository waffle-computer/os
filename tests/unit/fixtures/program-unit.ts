import { sha256Hex } from '../../../scripts/release-pin'
import { Mode, type Unit } from '../../../src/session/catalog'
import { encode } from '../../../src/session/disk'
import { receipt } from './receipt'

/** A program whose bytes its own address carries, as a session installs it. */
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
