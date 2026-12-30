import {
  BROTLI_MEDIA_TYPE,
  GZIP_MEDIA_TYPE,
  WASM_MEDIA_TYPE,
  wasmFile,
  type CatalogArtifact,
} from '../../../scripts/release-pin.ts'
import { receipt } from './receipt'

type Output = Parameters<typeof receipt>[0]

/** One WebAssembly file as a release lists it, with an artifact for each of its three names. */
export function catalogWasm(name: string, output: Output) {
  const file = wasmFile(name)
  const artifacts: CatalogArtifact[] = [
    { filename: file.wasm, mediaType: WASM_MEDIA_TYPE, ...output },
    { filename: file.gzip, mediaType: GZIP_MEDIA_TYPE, ...output },
    { filename: file.brotli, mediaType: BROTLI_MEDIA_TYPE, ...output },
  ]
  return { file, artifacts }
}

/** A catalog program without fork files, and the artifacts its family has to list for it. */
export function catalogProgram(id: string, output: Output) {
  const { file, artifacts } = catalogWasm(`${id}.wasm`, output)
  const program = {
    id,
    target: 'wasm32-wasip1-threads',
    path: `/usr/bin/${id}`,
    aliases: [`/bin/${id}`],
    ...file,
    copies: [] as (typeof file)[],
    prepared: receipt(output),
  }
  return { program, artifacts }
}
