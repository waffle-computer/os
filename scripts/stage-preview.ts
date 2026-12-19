import { execFile } from 'node:child_process'
import { copyFile, lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib'
import {
  DEMO_MANIFEST_MAX_BYTES,
  DEMO_MANIFEST_SCHEMA,
  DEMO_MAX_BYTES,
  DEMO_WASM_EXTENSION,
  hasWasmMagic,
  isValidDemoName,
  type PreviewDemoEntry,
  type PreviewDemoManifest,
} from '../src/session/demo-contract.ts'
import { readMetadata } from './preview-build.ts'
import { stageAssets, stageFiles, writeInventory, type PreviousStage } from './preview-inventory.ts'
import { isCompressiblePath } from './preview-server.ts'
import { sha256Hex } from './release-pin.ts'

export { DEMO_MANIFEST_MAX_BYTES, DEMO_MANIFEST_SCHEMA, DEMO_MAX_BYTES }

const USAGE =
  'Usage: bun run preview:stage <empty directory> [--previous <stage> [--bootstrap-inventory <file>]] [--demos <dir> [--replace-demos]]'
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

export type StagedDemoEntry = PreviewDemoEntry
export type StagedDemoManifest = PreviewDemoManifest

export interface StagePreviewOptions extends PreviousStage {
  readonly target: string
  readonly demosDir?: string
  readonly sourceDir?: string
  readonly serverScript?: string
  readonly maxWasmBytes?: number
  readonly maxManifestBytes?: number
}

export function parseStageArgs(argv: readonly string[]): StagePreviewOptions {
  const path = { type: 'string', multiple: true } as const
  try {
    const { values, positionals } = parseArgs({
      args: argv.slice(),
      allowPositionals: true,
      options: {
        demos: path,
        previous: path,
        'bootstrap-inventory': path,
        'replace-demos': { type: 'boolean' },
      },
    })
    if (!positionals[0] || positionals.length !== 1) throw new Error(USAGE)
    for (const value of Object.values(values)) {
      if (Array.isArray(value) && (value.length !== 1 || !value[0])) throw new Error(USAGE)
    }
    return {
      target: positionals[0],
      demosDir: values.demos?.[0],
      previous: values.previous?.[0],
      bootstrapInventory: values['bootstrap-inventory']?.[0],
      replaceDemos: values['replace-demos'],
    }
  } catch {
    throw new Error(USAGE)
  }
}

function commandNameForFile(file: string): string {
  const name = file.slice(0, -DEMO_WASM_EXTENSION.length)
  if (!isValidDemoName(name)) {
    throw new Error(`Invalid preview demo command name: ${file}`)
  }
  return name
}

async function readDemoEntry(
  demosDir: string,
  file: string,
  maxWasmBytes: number,
): Promise<StagedDemoEntry> {
  const fullPath = join(demosDir, file)
  const info = await lstat(fullPath)
  if (!info.isFile() || info.nlink !== 1)
    throw new Error(`Demo entry is not a regular file: ${fullPath}`)
  if (info.size > maxWasmBytes) {
    throw new Error(`Demo file exceeds ${maxWasmBytes} bytes: ${fullPath}`)
  }
  const bytes = await readFile(fullPath)
  if (bytes.byteLength > maxWasmBytes) {
    throw new Error(`Demo file exceeds ${maxWasmBytes} bytes: ${fullPath}`)
  }
  if (!hasWasmMagic(bytes)) throw new Error(`Demo file is not a WebAssembly binary: ${fullPath}`)
  return {
    name: commandNameForFile(file),
    file,
    bytes: bytes.byteLength,
    sha256: sha256Hex(bytes),
  }
}

async function stageDemos(
  demosDir: string,
  distDir: string,
  maxWasmBytes: number,
  maxManifestBytes: number,
  preserve: boolean,
): Promise<StagedDemoManifest> {
  const dirInfo = await lstat(demosDir)
  if (!dirInfo.isDirectory()) throw new Error(`Demo directory not found: ${demosDir}`)
  const wasmFiles = (await readdir(demosDir))
    .filter((file) => file.endsWith(DEMO_WASM_EXTENSION))
    .toSorted((left, right) => left.localeCompare(right))
  if (wasmFiles.length === 0) throw new Error(`No .wasm demo files found in ${demosDir}`)

  const commands: StagedDemoEntry[] = []
  for (const file of wasmFiles) {
    commands.push(await readDemoEntry(demosDir, file, maxWasmBytes))
  }

  const manifest: StagedDemoManifest = {
    schema: DEMO_MANIFEST_SCHEMA,
    commands,
  }
  const serialized = JSON.stringify(manifest, null, 2) + '\n'
  if (Buffer.byteLength(serialized, 'utf8') > maxManifestBytes) {
    throw new Error(`Demo manifest exceeds ${maxManifestBytes} bytes`)
  }

  if (preserve && readMetadata(join(demosDir, 'manifest.json')) !== serialized) {
    throw new Error('Previous demo files differ from their manifest')
  }

  const targetDemosDir = join(distDir, 'demos')
  await mkdir(targetDemosDir, { recursive: true })
  for (const file of wasmFiles) {
    await copyFile(join(demosDir, file), join(targetDemosDir, file))
  }
  await writeFile(join(targetDemosDir, 'manifest.json'), serialized)
  return manifest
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

export async function stagePreview(
  options: StagePreviewOptions,
): Promise<StagedDemoManifest | undefined> {
  const {
    previous,
    target,
    demosDir,
    sourceDir = 'dist',
    serverScript = 'scripts/preview-server.ts',
    maxWasmBytes = DEMO_MAX_BYTES,
    maxManifestBytes = DEMO_MANIFEST_MAX_BYTES,
  } = options
  await mkdir(target, { recursive: true })
  if ((await readdir(target)).length) throw new Error('Choose an empty preview directory.')
  const targetDist = join(target, 'dist')
  const assets = stageAssets(sourceDir, target, options)
  if (options.replaceDemos && !demosDir) throw new Error('Supply replacement demos with --demos')
  const preserve =
    previous !== undefined &&
    !options.replaceDemos &&
    (await readdir(join(previous, 'dist'))).includes('demos')
  if (preserve && (!demosDir || resolve(demosDir) !== resolve(previous, 'dist/demos'))) {
    throw new Error('Pass the previous dist/demos with --demos or explicitly use --replace-demos')
  }
  await bundleServer(serverScript, join(target, 'server.ts'))
  const manifest = demosDir
    ? await stageDemos(demosDir, targetDist, maxWasmBytes, maxManifestBytes, preserve)
    : undefined
  writeInventory(target, assets)
  await precompressTree(targetDist)
  stageFiles(target)
  return manifest
}

if (import.meta.main) {
  await stagePreview(parseStageArgs(process.argv.slice(2)))
}
