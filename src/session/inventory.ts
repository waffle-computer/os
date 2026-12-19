import type { RootedFilesystem } from '@waffle-os/runtime'
import {
  DIRECTORIES,
  imagePath,
  LEGACY_DIRECTORIES,
  Link,
  Mode,
  STAMP,
  PYTHON,
  type Manifest,
  type FileRecord,
  type Alias,
  type Image,
} from './catalog'
import { conflict, decode, digest, Kind, names, owned, stat } from './disk'

export const generationPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const HASH = /^[0-9a-f]{64}$/
const safe = (path: string) =>
  typeof path === 'string' &&
  /^\/(usr|bin|sbin|Lib|cross-build)\//.test(path) &&
  path
    .slice(1)
    .split('/')
    .every((part) => part && part !== '.' && part !== '..' && !part.includes('\0'))
const validFile = (file: FileRecord) =>
  file !== null &&
  safe(file.path) &&
  HASH.test(file.sha256) &&
  Number.isSafeInteger(file.bytes) &&
  file.bytes >= 0 &&
  (file.mode === Mode.Data || file.mode === Mode.Executable)
const validLink = (link: Alias) =>
  link !== null && safe(link.path) && safe(link.target) && Object.values(Link).includes(link.kind)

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

export async function readManifest(root: RootedFilesystem, id: string) {
  const path = imagePath(id) + '/' + STAMP
  if (
    !generationPattern.test(id) ||
    !owned(await stat(root, imagePath(id)), Kind.Directory, Mode.Executable)
  )
    throw conflict(path)
  if (!owned(await stat(root, path), Kind.File, Mode.Data)) throw conflict(path)
  const { bytes } = await root.readFile(path)
  let value: Manifest
  try {
    value = JSON.parse(decode(bytes))
  } catch {
    throw conflict(path)
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    value.generation !== id ||
    !Array.isArray(value.files) ||
    !Array.isArray(value.links) ||
    !HASH.test(value.image) ||
    !Array.isArray(value.installed) ||
    !value.installed.every((name) => typeof name === 'string')
  )
    throw conflict(path)
  if (!value.files.every(validFile) || !value.links.every(validLink)) throw conflict(path)
  const paths = value.files
    .map((f) => f.path)
    .concat(
      value.links.map((l) => l.path),
      materializeDirs(value.files, value.links),
    )
  if (
    new Set(paths).size !== paths.length ||
    new Set(value.installed).size !== value.installed.length
  )
    throw conflict(path)
  return value
}

export function checkMembership(record: Manifest, image: Image) {
  const units = image.units.filter((u) => record.installed.includes(u.name))
  const files = units.map((u) => u.file)
  const links = units.flatMap((u) => u.links)
  const library = record.files.filter((f) => f.mode === Mode.Data)
  const archive = units.some((u) => u.name === PYTHON) ? image.archive : undefined
  if (
    units.length !== record.installed.length ||
    record.archive !== archive?.sha256 ||
    library.length !== (archive?.payloadFiles ?? 0) ||
    JSON.stringify(record.files) !== JSON.stringify(files.concat(library)) ||
    JSON.stringify(record.links) !== JSON.stringify(links)
  )
    throw conflict(imagePath(record.generation))
}

type Entry = Awaited<ReturnType<RootedFilesystem['stat']>>
export type DirectoryVersions = ReadonlyMap<string, Entry['version']>

async function walk(
  root: RootedFilesystem,
  base: string,
  path: string,
  found: Map<string, Entry>,
  signal: AbortSignal,
) {
  for (const name of await names(root, base + path)) {
    signal.throwIfAborted()
    const key = path + '/' + name
    const entry = await root.stat(base + key, { follow: false })
    found.set(key, entry)
    if (entry.kind === Kind.Directory) await walk(root, base, key, found, signal)
  }
}

async function matches(
  root: RootedFilesystem,
  base: string,
  file: FileRecord,
  entry: Entry | undefined,
) {
  if (!entry || !owned(entry, Kind.File, file.mode) || entry.size !== BigInt(file.bytes))
    return false
  const { bytes } = await root.readFile(base + file.path, { maxBytes: file.bytes || 1 })
  return (await digest(bytes)) === file.sha256
}
async function aliasMatches(
  root: RootedFilesystem,
  base: string,
  alias: Alias,
  entries: Map<string, Entry>,
) {
  const entry = entries.get(alias.path)
  if (alias.kind === Link.Hard)
    return entry?.kind === Kind.File && entry.ino === entries.get(alias.target)?.ino
  return owned(entry, Kind.Link) && decode(await root.readlink(base + alias.path)) === alias.target
}

export async function inspect(root: RootedFilesystem, record: Manifest, signal: AbortSignal) {
  const base = imagePath(record.generation)
  const entries = new Map<string, Entry>()
  const directories = new Map([[base, (await root.stat(base, { follow: false })).version]])
  await walk(root, base, '', entries, signal)
  const expected = new Set(['/' + STAMP])
  const changes = new Set<string>()
  const verified = new Map<string, FileRecord>()
  for (const directory of dirs(record.files, record.links)) {
    expected.add(directory)
    if (!owned(entries.get(directory), Kind.Directory, Mode.Executable)) changes.add(directory)
  }
  // Allow clean host-created base directories (such as `/sbin` on an empty generation)
  // without requiring them on pre-`/sbin` historical manifests.
  for (const baseDir of DIRECTORIES) {
    const key = '/' + baseDir
    if (expected.has(key)) continue
    if (owned(entries.get(key), Kind.Directory, Mode.Executable)) expected.add(key)
  }
  for (const file of record.files) {
    signal.throwIfAborted()
    expected.add(file.path)
    if (await matches(root, base, file, entries.get(file.path))) verified.set(file.path, file)
    else changes.add(file.path)
  }
  for (const alias of record.links) {
    signal.throwIfAborted()
    expected.add(alias.path)
    if (!(await aliasMatches(root, base, alias, entries))) changes.add(alias.path)
  }
  for (const [key, entry] of entries) {
    if (!expected.has(key)) changes.add(key)
    if (entry.kind === Kind.Directory) directories.set(base + key, entry.version)
  }
  const paths = Array.from(changes)
  paths.sort()
  const fingerprint = JSON.stringify(paths.map((path) => [path, entries.get(path)?.version]))
  return { paths, verified, fingerprint, directories }
}

// A guest can replace a name after we linked its inode into the draft.
// Recheck the source directories before authorizing cleanup of a clean image.
export async function directoriesChanged(
  root: RootedFilesystem,
  directories: DirectoryVersions,
  signal: AbortSignal,
) {
  for (const [path, before] of directories) {
    signal.throwIfAborted()
    const after = (await stat(root, path))?.version
    if (after?.file !== before.file || after.metadata !== before.metadata) return true
  }
  return false
}
