import type { PreparedReceipt } from '@waffle-os/runtime/programs'

export const PYTHON = 'python'
export const PYTHON_STDLIB_KEY = 'python/stdlib'
export const ROOT_MOUNT = '/'
export const SKEL_MOUNT = '/etc/skel'
export const PAYLOAD_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/
export const PAYLOAD_KEY_PATTERN = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/
export const BASE = 'base'
export const SBIN = 'sbin'
export const BootFamily = {
  Init: 'init',
  Hostctl: 'hostctl',
  Dash: 'dash',
  Bash: 'bash',
} as const
export const BOOT_CRITICAL_FAMILIES: readonly string[] = [
  BootFamily.Init,
  BootFamily.Hostctl,
  BootFamily.Dash,
  BootFamily.Bash,
]
export const Mode = { Executable: 0o755, Data: 0o644, Private: 0o700, Permissions: 0o7777 } as const
export const Link = { Hard: 'hard', Symbolic: 'symbolic' } as const
export const LEGACY_TREES: readonly string[] = ['usr', 'bin', 'Lib', 'cross-build']
export const TREES: readonly string[] = ['usr', 'bin', SBIN, 'Lib', 'cross-build']
export const LEGACY_DIRECTORIES: readonly string[] = LEGACY_TREES.concat('usr/bin')
export const DIRECTORIES: readonly string[] = TREES.concat('usr/bin')
export const CONTROL = '.waffle'
export const IMAGES = CONTROL + '/images'
export const CURRENT = CONTROL + '/current'
export const STAMP = 'manifest.json'
export const imagePath = (id: string) => IMAGES + '/' + id

export interface FileRecord {
  path: string
  mode: number
  bytes: number
  sha256: string
  payload?: string
}
export interface Alias {
  path: string
  target: string
  kind: (typeof Link)[keyof typeof Link]
}
export interface Unit {
  name: string
  family: string
  base: boolean
  file: FileRecord
  links: Alias[]
  payloads: readonly string[]
  receipt: PreparedReceipt
}
export interface PayloadDescriptor {
  readonly key: string
  readonly family: string
  readonly name: string
  readonly mountPath: string
  readonly url: string
  readonly sha256: string
  readonly compressedBytes: number
  readonly tarBytes: number
  readonly payloadFiles: number
  readonly payloadBytes: number
}
export interface HomeDefault {
  readonly path: string
  readonly text: string
}
export interface Image {
  readonly homeDefault?: HomeDefault
  id: string
  release: string
  host: number
  units: Unit[]
  payloads: Readonly<Record<string, PayloadDescriptor>>
  urls: Record<string, string>
}
export interface Manifest {
  generation: string
  image: string
  installed: string[]
  files: FileRecord[]
  links: Alias[]
  /** Present on all v5+ generations; omitted only on pre-v5 manifests read for upgrade or retirement. */
  payloads?: Readonly<Record<string, string>>
}

export function payloadKey(family: string, name: string): string {
  return `${family}/${name}`
}

export function isCanonicalMountPath(mountPath: string): boolean {
  if (mountPath === ROOT_MOUNT) return true
  if (!mountPath.startsWith('/') || mountPath.endsWith('/')) return false
  return mountPath
    .slice(1)
    .split('/')
    .every((part) => Boolean(part) && part !== '.' && part !== '..' && !/[\\\0]/.test(part))
}

export function validImageMountPath(mountPath: string): boolean {
  if (mountPath === ROOT_MOUNT) return true
  if (!isCanonicalMountPath(mountPath)) return false
  return /^\/(usr|bin|sbin|Lib|cross-build)(?:\/|$)/.test(mountPath)
}

export function mountMemberPath(mountPath: string, memberPath: string): string {
  return mountPath === ROOT_MOUNT ? '/' + memberPath : mountPath + '/' + memberPath
}

export function member(unit: Unit, path: string) {
  return unit.file.path === path || unit.links.some((link) => link.path === path)
}

function collectDirs(
  base: readonly string[],
  files: readonly FileRecord[],
  links: readonly Alias[],
): string[] {
  const set = new Set(base.map((path) => '/' + path))
  const addParents = (path: string) => {
    let parent = path.slice(0, path.lastIndexOf('/'))
    while (parent && !set.has(parent)) {
      set.add(parent)
      parent = parent.slice(0, parent.lastIndexOf('/'))
    }
  }
  for (const file of files) addParents(file.path)
  for (const link of links) addParents(link.path)
  const paths = Array.from(set)
  paths.sort()
  return paths
}

/**
 * Derive required directories for inspecting a manifest.
 * Pre-`/sbin` generations only contained `LEGACY_DIRECTORIES`, so `/sbin` is required
 * only when the manifest itself contains files or links under `/sbin/`.
 */
export function dirs(files: readonly FileRecord[], links: readonly Alias[] = []): string[] {
  return collectDirs(LEGACY_DIRECTORIES, files, links)
}

/** All directories materialized for a newly published generation (includes `/sbin`). */
export function materializeDirs(
  files: readonly FileRecord[],
  links: readonly Alias[] = [],
): string[] {
  return collectDirs(DIRECTORIES, files, links)
}

export const isSafeImagePath = (path: string) =>
  typeof path === 'string' &&
  /^\/(usr|bin|sbin|Lib|cross-build)\//.test(path) &&
  path
    .slice(1)
    .split('/')
    .every((part) => Boolean(part) && part !== '.' && part !== '..' && !/[\\\0]/.test(part))

/** The catalog and installed generations share one namespace, including implicit parents. */
export function validImagePaths(files: readonly FileRecord[], links: readonly Alias[]): boolean {
  if (!files.every((file) => isSafeImagePath(file.path))) return false
  if (!links.every((link) => isSafeImagePath(link.path) && isSafeImagePath(link.target)))
    return false
  const paths = files
    .map((file) => file.path)
    .concat(
      links.map((link) => link.path),
      materializeDirs(files, links),
    )
  return new Set(paths).size === paths.length
}
