import type { PreparedReceipt } from '@waffle-os/runtime/programs'

export const FASTFETCH = 'fastfetch'
export const FASTFETCH_PROGRAM_PATH = '/usr/bin/' + FASTFETCH
export const FASTFETCH_CONFIG_KEY = FASTFETCH + '/config'
export const FASTFETCH_CONFIG_MOUNT = '/etc/xdg/' + FASTFETCH
export const FASTFETCH_CONFIG_PATH = FASTFETCH_CONFIG_MOUNT + '/config.jsonc'
export const PYTHON = 'python'
export const PYTHON_VERSION = '3.15'
export const PYTHON_LIBRARY = `/usr/local/lib/python${PYTHON_VERSION}/`
export const PYTHON_STDLIB_KEY = 'python/stdlib'
export const ROOT_MOUNT = '/'
export const SKEL_MOUNT = '/etc/skel'
export const PAYLOAD_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/
export const PAYLOAD_KEY_PATTERN = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/
export const BASE = 'base'
export const SBIN = 'sbin'
export const ProgramState = {
  Installed: 'installed',
  OnDemand: 'on-demand',
  Pending: 'pending',
  Failed: 'failed',
} as const
export type ProgramState = (typeof ProgramState)[keyof typeof ProgramState]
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
export const USR = 'usr'
export const SHARED = USR + '/share'
export const ZONES = SHARED + '/zoneinfo'
/** Every home links these folders, even while they are empty. */
export const TREES: readonly string[] = ['bin', SBIN, USR + '/bin', USR + '/local']
/** A home links these only while its image has files in them. */
export const OPTIONAL_TREES: readonly string[] = [USR + '/sbin', USR + '/libexec']
export const DIRECTORIES: readonly string[] = [USR].concat(TREES)
const SHARED_PREFIX = '/' + SHARED + '/'
const ZONE_ROOT = '/' + ZONES
const ROOTS = TREES.concat(OPTIONAL_TREES).map((path) => '/' + path)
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
}
export interface Unit {
  name: string
  family: string
  base: boolean
  readonly onDemand?: true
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
  /** The OS approves this member independently of the release archive. */
  readonly approvedMember?: Readonly<Pick<FileRecord, 'bytes' | 'sha256'>>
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
  payloads: Readonly<Record<string, string>>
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
  return ROOTS.includes(mountPath) || isSafeImagePath(mountPath)
}

export function validPayloadPlacement(descriptor: PayloadDescriptor): boolean {
  const { key, family, name, mountPath, approvedMember } = descriptor
  if (typeof family !== 'string' || typeof name !== 'string') return false
  if (key !== payloadKey(family, name)) return false
  if (family !== FASTFETCH) return approvedMember === undefined && validImageMountPath(mountPath)
  return (
    key === FASTFETCH_CONFIG_KEY &&
    mountPath === FASTFETCH_CONFIG_MOUNT &&
    descriptor.payloadFiles === 1 &&
    approvedMember?.bytes === descriptor.payloadBytes
  )
}

export function mountMemberPath(mountPath: string, memberPath: string): string {
  return mountPath === ROOT_MOUNT ? '/' + memberPath : mountPath + '/' + memberPath
}

export function member(unit: Unit, path: string) {
  return unit.file.path === path || unit.links.some((link) => link.path === path)
}

export type ImagePath = Pick<FileRecord, 'path' | 'mode' | 'payload'>

export function dirs(files: readonly ImagePath[], links: readonly Alias[]): string[] {
  const set = new Set(DIRECTORIES.map((path) => '/' + path))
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

function inTree(path: string) {
  return ROOTS.some((root) => path.startsWith(root + '/'))
}

export function isSafeImagePath(path: string) {
  if (typeof path !== 'string' || !isCanonicalMountPath(path)) return false
  if (inTree(path)) return true
  return path.startsWith(SHARED_PREFIX) && path !== ZONE_ROOT && !path.startsWith(ZONE_ROOT + '/')
}

/** Historical generations keep their own byte counts and hashes. Only placement is structural. */
export function validPayloadPath(path: string, key: string | undefined): boolean {
  if (key === FASTFETCH_CONFIG_KEY) return path === FASTFETCH_CONFIG_PATH
  return isSafeImagePath(path)
}

/** The catalog and installed generations share one namespace, including implicit parents. */
export function validImagePaths(files: readonly ImagePath[], links: readonly Alias[]): boolean {
  const programs = new Set<string>()
  for (const file of files) {
    if (!validPayloadPath(file.path, file.payload)) return false
    if (file.mode === Mode.Data) continue
    if (file.payload !== undefined || !inTree(file.path)) return false
    programs.add(file.path)
  }
  for (const alias of links) {
    if (!isSafeImagePath(alias.path) || !inTree(alias.path) || !programs.has(alias.target))
      return false
  }
  const paths = files
    .map((file) => file.path)
    .concat(
      links.map((link) => link.path),
      dirs(files, links),
    )
  return new Set(paths).size === paths.length
}
