import { copyFile, cp, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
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
import { sha256Hex } from './release-pin.ts'

export { DEMO_MANIFEST_MAX_BYTES, DEMO_MANIFEST_SCHEMA, DEMO_MAX_BYTES }

const DEMOS_FLAG = '--demos'
const USAGE = 'Usage: bun run preview:stage <empty directory> [--demos <dir>]'

export type StagedDemoEntry = PreviewDemoEntry
export type StagedDemoManifest = PreviewDemoManifest

export interface StagePreviewOptions {
  readonly target: string
  readonly demosDir?: string
  readonly sourceDir?: string
  readonly serverScript?: string
  readonly maxWasmBytes?: number
  readonly maxManifestBytes?: number
}

export function parseStageArgs(argv: readonly string[]): StagePreviewOptions {
  let target: string | undefined
  let demosDir: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === DEMOS_FLAG) {
      const value = argv[++i]
      if (!value || value.startsWith('-')) throw new Error(USAGE)
      if (demosDir !== undefined) throw new Error(USAGE)
      demosDir = value
      continue
    }
    if (arg.startsWith('-')) throw new Error(USAGE)
    if (target !== undefined) throw new Error(USAGE)
    target = arg
  }
  if (!target) throw new Error(USAGE)
  return { target, demosDir }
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
  const info = await stat(fullPath)
  if (!info.isFile()) throw new Error(`Demo entry is not a regular file: ${fullPath}`)
  if (info.size > maxWasmBytes) {
    throw new Error(`Demo file exceeds ${maxWasmBytes} bytes: ${fullPath}`)
  }
  const bytes = new Uint8Array(await readFile(fullPath))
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
): Promise<StagedDemoManifest> {
  const dirInfo = await stat(demosDir)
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

  const targetDemosDir = join(distDir, 'demos')
  await mkdir(targetDemosDir, { recursive: true })
  for (const file of wasmFiles) {
    await copyFile(join(demosDir, file), join(targetDemosDir, file))
  }
  await writeFile(join(targetDemosDir, 'manifest.json'), serialized)
  return manifest
}

export async function stagePreview(
  options: StagePreviewOptions,
): Promise<StagedDemoManifest | undefined> {
  const {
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
  await cp(sourceDir, targetDist, { recursive: true })
  await copyFile(serverScript, join(target, 'server.ts'))
  if (!demosDir) return undefined
  return stageDemos(demosDir, targetDist, maxWasmBytes, maxManifestBytes)
}

if (import.meta.main) {
  await stagePreview(parseStageArgs(process.argv.slice(2)))
}
