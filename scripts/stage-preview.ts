import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib'
import { stageAssets, stageFiles, writeInventory, type PreviousStage } from './preview-inventory.ts'
import { isCompressiblePath } from './preview-server.ts'

const USAGE =
  'Usage: bun run preview:stage <empty directory> [--previous <stage> [--bootstrap-inventory <file>]]'
const MIN_COMPRESS_BYTES = 1024
const BROTLI_QUALITY = 6
const GZIP_LEVEL = 6
const COMPRESS_CONCURRENCY = 4
const SIDECAR_BR = '.br'
const SIDECAR_GZ = '.gz'
const BINARY_COMPRESSIBLE_EXTENSIONS: ReadonlySet<string> = new Set(['.wasm'])

const execFileAsync = promisify(execFile)
const brotliCompressAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)

export interface StagePreviewOptions extends PreviousStage {
  readonly target: string
  readonly sourceDir?: string
  readonly serverScript?: string
}

export function parseStageArgs(argv: readonly string[]): StagePreviewOptions {
  const path = { type: 'string', multiple: true } as const
  try {
    const { values, positionals } = parseArgs({
      args: argv.slice(),
      allowPositionals: true,
      options: {
        previous: path,
        'bootstrap-inventory': path,
      },
    })
    if (!positionals[0] || positionals.length !== 1) throw new Error(USAGE)
    for (const value of Object.values(values)) {
      if (Array.isArray(value) && (value.length !== 1 || !value[0])) throw new Error(USAGE)
    }
    return {
      target: positionals[0],
      previous: values.previous?.[0],
      bootstrapInventory: values['bootstrap-inventory']?.[0],
    }
  } catch {
    throw new Error(USAGE)
  }
}

async function compressFile(filePath: string): Promise<void> {
  const bytes = await readFile(filePath)
  if (bytes.byteLength < MIN_COMPRESS_BYTES) return
  const ext = extname(filePath).toLowerCase()
  const brotliMode = BINARY_COMPRESSIBLE_EXTENSIONS.has(ext)
    ? zlibConstants.BROTLI_MODE_GENERIC
    : zlibConstants.BROTLI_MODE_TEXT
  const [br, gz] = await Promise.all([
    brotliCompressAsync(bytes, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
        [zlibConstants.BROTLI_PARAM_MODE]: brotliMode,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: bytes.byteLength,
      },
    }),
    gzipAsync(bytes, { level: GZIP_LEVEL }),
  ])
  const writes: Promise<void>[] = []
  if (br.byteLength < bytes.byteLength) writes.push(writeFile(filePath + SIDECAR_BR, br))
  if (gz.byteLength < bytes.byteLength) writes.push(writeFile(filePath + SIDECAR_GZ, gz))
  await Promise.all(writes)
}

async function precompressTree(distDir: string): Promise<void> {
  const files = stageFiles(distDir)
    .filter(isCompressiblePath)
    .map((path) => join(distDir, path))
  if (files.length === 0) return
  let index = 0
  const workers = Array.from({ length: Math.min(COMPRESS_CONCURRENCY, files.length) }, async () => {
    while (index < files.length) {
      const next = files[index++]!
      await compressFile(next)
    }
  })
  await Promise.all(workers)
}

/** The preview runs away from this repository, so its server takes everything it imports along. */
async function bundleServer(source: string, target: string): Promise<void> {
  await execFileAsync('bun', ['build', source, '--target=bun', `--outfile=${target}`])
}

export async function stagePreview(options: StagePreviewOptions): Promise<void> {
  const { target, sourceDir = 'dist', serverScript = 'scripts/preview-server.ts' } = options
  await mkdir(target, { recursive: true })
  if ((await readdir(target)).length) throw new Error('Choose an empty preview directory.')
  const assets = stageAssets(sourceDir, target, options)
  await bundleServer(serverScript, join(target, 'server.ts'))
  writeInventory(target, assets)
  await precompressTree(join(target, 'dist'))
  stageFiles(target)
}

if (import.meta.main) {
  await stagePreview(parseStageArgs(process.argv.slice(2)))
}
