import {
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import {
  ASSETS,
  INDEX,
  INVENTORY,
  MAX_METADATA_BYTES,
  isAsset,
  isSidecar,
  originalIndex,
  readMetadata,
  stamp,
} from './preview-build.ts'
import { BUILD_ID_PATTERN } from './preview-contract.ts'
import { sha256Hex } from './release-pin.ts'

const MAX_STAGE_BYTES = 256 * 1024 * 1024
const MAX_FILES = 10_000

interface Asset {
  readonly path: string
  readonly bytes: number
  readonly sha256: string
}

interface BuildAssets {
  readonly id: string
  readonly current: readonly Asset[]
  readonly previous: readonly Asset[]
}

interface Inventory extends BuildAssets {
  readonly demoManifest: string | null
}

function demoDigest(dist: string): string | null {
  const demos = join(dist, 'demos')
  if (!lstatSync(demos, { throwIfNoEntry: false })) return null
  return sha256Hex(readMetadata(join(demos, 'manifest.json')))
}

export function stageFiles(root: string): string[] {
  const files: string[] = []
  let bytes = 0
  function visit(path: string) {
    if (path.includes('\\')) throw new Error(`Invalid preview path: ${path}`)
    const file = join(root, path)
    const info = lstatSync(file)
    if (info.isDirectory()) {
      for (const name of readdirSync(file)) visit(path ? `${path}/${name}` : name)
      return
    }
    if (!info.isFile() || info.nlink !== 1) throw new Error(`Expected regular file: ${file}`)
    files.push(path)
    bytes += info.size
    if (files.length > MAX_FILES || bytes > MAX_STAGE_BYTES) {
      throw new Error('Preview exceeds stage limits')
    }
  }
  visit('')
  return files
}

function inventory(dist: string, files: readonly string[]): Asset[] {
  const assets: Asset[] = []
  const paths = new Set(files)
  for (const path of files.toSorted()) {
    if (!path.startsWith(ASSETS)) continue
    if (isSidecar(path)) {
      const original = path.slice(0, path.lastIndexOf('.'))
      if (isAsset(original) && paths.has(original)) continue
    }
    if (!isAsset(path)) throw new Error(`Invalid preview asset: ${path}`)
    const bytes = readFileSync(join(dist, path))
    assets.push({ path, bytes: bytes.length, sha256: sha256Hex(bytes) })
  }
  if (!assets.length) throw new Error('Missing preview assets')
  return assets
}

function identify(index: string, current: readonly Asset[]): string {
  return sha256Hex(JSON.stringify([sha256Hex(index), current]))
}

function serialize(manifest: Inventory): string {
  const text = JSON.stringify(manifest) + '\n'
  if (Buffer.byteLength(text) > MAX_METADATA_BYTES) throw new Error('Preview inventory too large')
  return text
}

function matchesBootstrap(
  text: string,
  assets: readonly Asset[],
  dist: string,
  replace: boolean,
): boolean {
  const sums = assets.map((asset) => `${asset.sha256}  ${asset.path}\n`).join('')
  if (!text.startsWith(sums)) return false
  const tail = text.slice(sums.length)
  const digest = tail ? tail.split(' ', 1)[0] : null
  if (
    tail &&
    (!digest || !BUILD_ID_PATTERN.test(digest) || tail !== `${digest}  demos/manifest.json\n`)
  )
    return false
  return replace || digest === demoDigest(dist)
}

function readPrevious(stage: string, options: PreviousStage): BuildAssets {
  const { bootstrapInventory: bootstrap, replaceDemos } = options
  const files = stageFiles(stage)
  const dist = join(stage, 'dist')
  const assets = inventory(
    dist,
    files.filter((path) => path.startsWith('dist/')).map((path) => path.slice('dist/'.length)),
  )
  const index = readMetadata(join(dist, INDEX))
  if (bootstrap !== undefined) {
    if (
      files.includes(INVENTORY) ||
      !matchesBootstrap(readMetadata(bootstrap), assets, dist, Boolean(replaceDemos))
    ) {
      throw new Error('Invalid bootstrap inventory')
    }
    const id = identify(index, assets)
    stamp(index, id)
    return { id, current: assets, previous: [] }
  }

  // Manifest paths never reach the filesystem. Reconstruct the canonical manifest
  // from disk, using the supplied partition only as a hint, then compare every byte.
  const text = readMetadata(join(stage, INVENTORY))
  const parsed = JSON.parse(text) as Inventory
  const retained = new Set(parsed.previous.map((asset) => asset.path))
  const current = assets.filter((asset) => !retained.has(asset.path))
  const previous = assets.filter((asset) => retained.has(asset.path))
  const original = originalIndex(index)
  const id = identify(original, current)
  const demoManifest = replaceDemos ? parsed.demoManifest : demoDigest(dist)
  if (
    demoManifest !== null &&
    (typeof demoManifest !== 'string' || !BUILD_ID_PATTERN.test(demoManifest))
  ) {
    throw new Error('Invalid demo manifest digest')
  }
  const manifest = { id, current, previous, demoManifest }
  if (!current.length || index !== stamp(original, id) || text !== serialize(manifest)) {
    throw new Error('Invalid previous preview inventory or index')
  }
  return manifest
}

export interface PreviousStage {
  readonly replaceDemos?: boolean
  readonly previous?: string
  readonly bootstrapInventory?: string
}

export function stageAssets(source: string, target: string, options: PreviousStage): BuildAssets {
  const { previous, bootstrapInventory } = options
  if (bootstrapInventory !== undefined && !previous) {
    throw new Error('Bootstrap requires a previous stage')
  }
  const files = stageFiles(source)
  if (files.some((path) => isSidecar(path) || path.startsWith('demos/'))) {
    throw new Error('Expected a clean build')
  }
  const current = inventory(source, files)
  const index = readMetadata(join(source, INDEX))
  const id = identify(index, current)
  let retained: readonly Asset[] = []
  if (previous !== undefined) {
    const old = readPrevious(previous, options)
    const byPath = new Map(current.map((asset) => [asset.path, asset.sha256]))
    for (const asset of old.current.concat(old.previous)) {
      const digest = byPath.get(asset.path)
      if (digest && digest !== asset.sha256)
        throw new Error(`Immutable asset changed: ${asset.path}`)
    }
    retained = id === old.id ? old.previous : old.current.filter((asset) => !byPath.has(asset.path))
  }
  const dist = join(target, 'dist')
  cpSync(source, dist, { recursive: true })
  for (const { path } of retained) {
    const file = join(dist, path)
    mkdirSync(dirname(file), { recursive: true })
    copyFileSync(join(previous!, 'dist', path), file)
  }
  const stamped = stamp(index, id)
  if (Buffer.byteLength(stamped) > MAX_METADATA_BYTES) throw new Error('Preview index too large')
  writeFileSync(join(dist, INDEX), stamped)
  return { id, current, previous: retained }
}

export function writeInventory(target: string, assets: BuildAssets): void {
  const demoManifest = demoDigest(join(target, 'dist'))
  writeFileSync(join(target, INVENTORY), serialize({ ...assets, demoManifest }))
}
