import type { PreparedReceipt } from '@waffle-os/runtime/programs'

export const PYTHON = 'python'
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
  receipt: PreparedReceipt
}
export interface ArchiveDescriptor {
  argv0: string
  sha256: string
  compressedBytes: number
  tarBytes: number
  payloadFiles: number
  payloadBytes: number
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
  archive: ArchiveDescriptor
  archiveUrl: string
  urls: Record<string, string>
}
export interface Manifest {
  generation: string
  image: string
  installed: string[]
  files: FileRecord[]
  links: Alias[]
  archive?: string
}

export function member(unit: Unit, path: string) {
  return unit.file.path === path || unit.links.some((link) => link.path === path)
}
