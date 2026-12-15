import { copyFile, cp, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sha256Hex } from './release-pin.ts'

export const DEMO_MANIFEST_SCHEMA = 'waffle-os-preview-demos/1'
const DEMOS_FLAG = '--demos'
const WASM_EXTENSION = '.wasm'
const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d] as const
const DEMO_NAME_PATTERN = /^[A-Za-z0-9._-]+$/
const USAGE = 'Usage: bun run preview:stage <empty directory> [--demos <dir>]'

export interface StagedDemoEntry {
  readonly name: string
  readonly file: string
  readonly bytes: number
  readonly sha256: string
}

export interface StagedDemoManifest {
  readonly schema: typeof DEMO_MANIFEST_SCHEMA
  readonly commands: readonly StagedDemoEntry[]
}

export interface StagePreviewOptions {
  readonly target: string
  readonly demosDir?: string
  readonly sourceDir?: string
  readonly serverScript?: string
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

function hasWasmMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < WASM_MAGIC.length) return false
  return WASM_MAGIC.every((expected, index) => bytes[index] === expected)
}

function commandNameForFile(file: string): string {
  const name = file.slice(0, -WASM_EXTENSION.length)
  if (!name || name === '.' || name === '..' || !DEMO_NAME_PATTERN.test(name)) {
    throw new Error(`Invalid preview demo command name: ${file}`)
  }
  return name
}

async function readDemoEntry(demosDir: string, file: string): Promise<StagedDemoEntry> {
  const fullPath = join(demosDir, file)
  const info = await stat(fullPath)
  if (!info.isFile()) throw new Error(`Demo entry is not a regular file: ${fullPath}`)
  const bytes = new Uint8Array(await readFile(fullPath))
  if (!hasWasmMagic(bytes)) throw new Error(`Demo file is not a WebAssembly binary: ${fullPath}`)
  return {
    name: commandNameForFile(file),
    file,
    bytes: bytes.byteLength,
    sha256: sha256Hex(bytes),
  }
}

async function stageDemos(demosDir: string, distDir: string): Promise<StagedDemoManifest> {
  const dirInfo = await stat(demosDir)
  if (!dirInfo.isDirectory()) throw new Error(`Demo directory not found: ${demosDir}`)
  const wasmFiles = (await readdir(demosDir))
    .filter((file) => file.endsWith(WASM_EXTENSION))
    .toSorted((left, right) => left.localeCompare(right))
  if (wasmFiles.length === 0) throw new Error(`No .wasm demo files found in ${demosDir}`)

  const targetDemosDir = join(distDir, 'demos')
  await mkdir(targetDemosDir, { recursive: true })

  const commands: StagedDemoEntry[] = []
  for (const file of wasmFiles) {
    const entry = await readDemoEntry(demosDir, file)
    await copyFile(join(demosDir, file), join(targetDemosDir, file))
    commands.push(entry)
  }

  const manifest: StagedDemoManifest = {
    schema: DEMO_MANIFEST_SCHEMA,
    commands,
  }
  await writeFile(join(targetDemosDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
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
  } = options
  await mkdir(target, { recursive: true })
  if ((await readdir(target)).length) throw new Error('Choose an empty preview directory.')
  const targetDist = join(target, 'dist')
  await cp(sourceDir, targetDist, { recursive: true })
  await copyFile(serverScript, join(target, 'server.ts'))
  if (!demosDir) return undefined
  return stageDemos(demosDir, targetDist)
}

if (import.meta.main) {
  await stagePreview(parseStageArgs(process.argv.slice(2)))
}
