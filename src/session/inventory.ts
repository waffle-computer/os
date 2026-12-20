import type { RootedFilesystem } from '@waffle-os/runtime'
import {
  DIRECTORIES,
  imagePath,
  dirs,
  validImagePaths,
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
const validFile = (file: FileRecord) =>
  file !== null &&
  HASH.test(file.sha256) &&
  Number.isSafeInteger(file.bytes) &&
  file.bytes >= 0 &&
  (file.mode === Mode.Data || file.mode === Mode.Executable)
const validLink = (link: Alias) => link !== null && Object.values(Link).includes(link.kind)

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
  if (
    !validImagePaths(value.files, value.links) ||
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
  const archive =
    record.archive !== undefined && units.some((u) => u.name === PYTHON) ? image.archive : undefined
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
  if (entry.pending) return file.mode === Mode.Executable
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
  const pending = new Map<string, FileRecord>()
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
    const entry = entries.get(file.path)
    if (!(await matches(root, base, file, entry))) {
      changes.add(file.path)
      continue
    }
    const files = entry?.pending ? pending : verified
    files.set(file.path, file)
  }
  for (const alias of record.links) {
    signal.throwIfAborted()
    expected.add(alias.path)
    if (await aliasMatches(root, base, alias, entries)) continue
    changes.add(alias.path)
    // A surviving hard link can still supply the original inode. Keep the change
    // in the hold fingerprint and only use a source inside the recorded image.
    if (alias.kind !== Link.Hard || pending.has(alias.target) || verified.has(alias.target))
      continue
    const file = record.files.find((file) => file.path === alias.target)
    if (!file) continue
    const source = { ...file, path: alias.path }
    const entry = entries.get(alias.path)
    if (!(await matches(root, base, source, entry))) continue
    const files = entry?.pending ? pending : verified
    files.set(alias.target, source)
  }
  for (const [key, entry] of entries) {
    if (!expected.has(key)) changes.add(key)
    if (entry.kind === Kind.Directory) directories.set(base + key, entry.version)
  }
  const paths = Array.from(changes)
  paths.sort()
  const fingerprint = JSON.stringify(paths.map((path) => [path, entries.get(path)?.version]))
  return { paths, verified, pending, fingerprint, directories }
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

export function reusable(source: FileRecord | undefined, file: FileRecord) {
  return source?.sha256 === file.sha256 && source.mode === file.mode && source.bytes === file.bytes
}
