import type { RootedFilesystem } from '@waffle-os/runtime'
import {
  dirs,
  FASTFETCH,
  FASTFETCH_CONFIG_KEY,
  FASTFETCH_CONFIG_PATH,
  FASTFETCH_PROGRAM_PATH,
  imagePath,
  Mode,
  PAYLOAD_KEY_PATTERN,
  ROOT_MOUNT,
  STAMP,
  validImagePaths,
  type Alias,
  type FileRecord,
  type Image,
  type Manifest,
} from './catalog'
import { conflict, decode, digest, Kind, names, owned, readImageFile, stat } from './disk'

export const generationPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const HASH = /^[0-9a-f]{64}$/

function validPayloadsMap(payloads: unknown): payloads is Readonly<Record<string, string>> {
  if (typeof payloads !== 'object' || payloads === null || Array.isArray(payloads)) return false
  for (const [key, sha256] of Object.entries(payloads)) {
    if (!PAYLOAD_KEY_PATTERN.test(key) || typeof sha256 !== 'string' || !HASH.test(sha256))
      return false
  }
  return true
}

function validFile(file: FileRecord, payloads: Readonly<Record<string, string>>): boolean {
  if (
    file === null ||
    typeof file !== 'object' ||
    typeof file.sha256 !== 'string' ||
    !HASH.test(file.sha256) ||
    !Number.isSafeInteger(file.bytes) ||
    file.bytes < 0
  )
    return false
  if (file.mode === Mode.Executable) return file.payload === undefined
  if (file.mode === Mode.Data) {
    return typeof file.payload === 'string' && Object.hasOwn(payloads, file.payload)
  }
  return false
}

const validLink = (link: Alias) =>
  link !== null &&
  typeof link === 'object' &&
  typeof link.path === 'string' &&
  typeof link.target === 'string'

/** A pending executable can precede its profile. A profile always belongs to Fastfetch. */
export function validInventory(record: Manifest) {
  if (!validImagePaths(record.files, record.links)) return false
  if (!record.payloads[FASTFETCH_CONFIG_KEY]) return true
  return (
    record.installed.includes(FASTFETCH) &&
    record.files.some((file) => file.path === FASTFETCH_CONFIG_PATH) &&
    record.files.some(
      (file) => file.path === FASTFETCH_PROGRAM_PATH && file.mode === Mode.Executable,
    ) &&
    !record.links.some((link) => link.target === FASTFETCH_PROGRAM_PATH)
  )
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
    typeof value.image !== 'string' ||
    !HASH.test(value.image) ||
    !Array.isArray(value.installed) ||
    !value.installed.every((name) => typeof name === 'string') ||
    !validPayloadsMap(value.payloads)
  )
    throw conflict(path)
  if (
    !value.files.every((file) => validFile(file, value.payloads)) ||
    !value.links.every(validLink)
  )
    throw conflict(path)
  if (!validInventory(value) || new Set(value.installed).size !== value.installed.length)
    throw conflict(path)
  return value
}

function verifyPayloadMembership(
  record: Manifest,
  image: Image,
  allowedKeys: ReadonlySet<string>,
  dataFiles: readonly FileRecord[],
) {
  const counts = new Map<string, number>()
  const totals = new Map<string, number>()
  for (const [key, sha256] of Object.entries(record.payloads)) {
    const descriptor = image.payloads[key]
    if (!descriptor || !allowedKeys.has(key) || descriptor.sha256 !== sha256)
      throw conflict(imagePath(record.generation))
    counts.set(key, 0)
    totals.set(key, 0)
  }
  for (const file of dataFiles) {
    const key = file.payload
    const descriptor = key ? image.payloads[key] : undefined
    if (!key || !descriptor || !counts.has(key)) throw conflict(imagePath(record.generation))
    const prefix = descriptor.mountPath === ROOT_MOUNT ? '/' : descriptor.mountPath + '/'
    if (!file.path.startsWith(prefix)) throw conflict(imagePath(record.generation))
    counts.set(key, counts.get(key)! + 1)
    totals.set(key, totals.get(key)! + file.bytes)
  }
  for (const [key, count] of counts) {
    const descriptor = image.payloads[key]!
    if (count !== descriptor.payloadFiles || totals.get(key) !== descriptor.payloadBytes)
      throw conflict(imagePath(record.generation))
  }
}

export function checkMembership(record: Manifest, image: Image) {
  const units = image.units.filter((u) => record.installed.includes(u.name))
  const files = units.map((u) => u.file)
  const links = units.flatMap((u) => u.links)
  const dataFiles = record.files.filter((f) => f.mode === Mode.Data)
  if (units.length !== record.installed.length) throw conflict(imagePath(record.generation))
  const allowedKeys = new Set(units.flatMap((u) => u.payloads))
  verifyPayloadMembership(record, image, allowedKeys, dataFiles)
  if (
    JSON.stringify(record.files) !== JSON.stringify(files.concat(dataFiles)) ||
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
  signal?: AbortSignal,
) {
  if (!entry || !owned(entry, Kind.File, file.mode) || entry.size !== BigInt(file.bytes))
    return false
  if (entry.pending) return file.mode === Mode.Executable
  const { bytes, version } = await readImageFile(root, base + file.path, file.bytes, signal)
  if (
    file.path === FASTFETCH_CONFIG_PATH &&
    (version.file !== entry.version.file || version.metadata !== entry.version.metadata)
  )
    return false
  return (await digest(bytes)) === file.sha256
}

// A saved digest describes the old inventory. Only the build can approve a system default.
function approvedProfile(image: Image, file: FileRecord) {
  const approved = image.payloads[FASTFETCH_CONFIG_KEY]?.approvedMember
  return approved?.bytes === file.bytes && approved.sha256 === file.sha256
}

export async function verifiedProfile(root: RootedFilesystem, image: Image, record: Manifest) {
  const archive = record.payloads[FASTFETCH_CONFIG_KEY]
  if (!archive) return true
  if (archive !== image.payloads[FASTFETCH_CONFIG_KEY]?.sha256) return false
  const file = record.files.find((file) => file.path === FASTFETCH_CONFIG_PATH)
  if (!file || !approvedProfile(image, file)) return false
  const base = imagePath(record.generation)
  let slash = file.path.indexOf('/', 1)
  while (slash !== -1) {
    const parent = await stat(root, base + file.path.slice(0, slash))
    if (!owned(parent, Kind.Directory, Mode.Executable)) return false
    slash = file.path.indexOf('/', slash + 1)
  }
  return matches(root, base, file, await stat(root, base + file.path))
}

export async function inspect(
  root: RootedFilesystem,
  record: Manifest,
  image: Image,
  signal: AbortSignal,
) {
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
    if (owned(entries.get(directory), Kind.Directory, Mode.Executable)) continue
    changes.add(directory)
    if (FASTFETCH_CONFIG_PATH.startsWith(directory + '/')) changes.add(FASTFETCH_CONFIG_PATH)
  }
  for (const file of record.files) {
    signal.throwIfAborted()
    expected.add(file.path)
    const entry = entries.get(file.path)
    const approved =
      file.path !== FASTFETCH_CONFIG_PATH ||
      (!changes.has(file.path) && approvedProfile(image, file))
    if (!approved || !(await matches(root, base, file, entry, signal))) {
      changes.add(file.path)
      continue
    }
    const files = entry?.pending ? pending : verified
    files.set(file.path, file)
  }
  for (const alias of record.links) {
    signal.throwIfAborted()
    expected.add(alias.path)
    const entry = entries.get(alias.path)
    if (entry?.kind === Kind.File && entry.ino === entries.get(alias.target)?.ino) continue
    changes.add(alias.path)
    // A surviving hard link can still supply the original inode. Keep the change
    // in the hold fingerprint and only use a source inside the recorded image.
    if (pending.has(alias.target) || verified.has(alias.target)) continue
    const file = record.files.find((file) => file.path === alias.target)
    if (!file) continue
    const source = { ...file, path: alias.path }
    if (!(await matches(root, base, source, entry, signal))) continue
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
