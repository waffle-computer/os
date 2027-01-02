import { Errno, type RootedFilesystem, type RuntimeFilesystem } from '@waffle-os/runtime'
import {
  CURRENT,
  FASTFETCH_CONFIG_KEY,
  FASTFETCH_CONFIG_MOUNT,
  FASTFETCH_CONFIG_PATH,
  Mode,
  OPTIONAL_TREES,
  SHARED,
  TREES,
  USR,
  ZONES,
  type Manifest,
} from './catalog'
import { conflict, decode, directory, encode, errno, Kind, owned, ROOT_OPTIONS, stat } from './disk'

const pointer = (name: string) => '/' + CURRENT + '/' + name

// A decoder can strip a leading byte order mark from a different link target.
async function pointsTo(root: RootedFilesystem, name: string, path: string) {
  const target = await root.readlink(name)
  const expected = encode(pointer(path))
  return target.length === expected.length && target.every((byte, i) => byte === expected[i])
}

async function fixed(root: RootedFilesystem, path: string, create: boolean, name = path) {
  const entry = await stat(root, name)
  if (!entry && create) return root.symlink(pointer(path), name)
  if (!owned(entry, Kind.Link) || !(await pointsTo(root, name, path))) throw conflict(path)
}

/** The kernel mounts time zones below /usr/share before the desktop selects its image. */
export async function fixedLinks(root: RootedFilesystem, create: boolean, partial = false) {
  for (const path of [USR, SHARED]) {
    if (!partial || (await stat(root, path))) await directory(root, path, create)
  }
  for (const path of TREES) {
    if (!partial || (await stat(root, path))) await fixed(root, path, create)
  }
}

const prefix = '/' + SHARED + '/'

function imageTree(path: string) {
  if (path.startsWith(prefix)) return SHARED + '/' + path.slice(prefix.length).split('/')[0]
  return OPTIONAL_TREES.find((tree) => path.startsWith('/' + tree + '/'))
}

/**
 * Folders that only some images have: a package's /usr/share/name and the optional program
 * folders. Their files move together through the current image link.
 */
function imageTrees(record: Manifest) {
  const trees = new Set<string>()
  const paths = record.files.map(({ path }) => path).concat(record.links.map(({ path }) => path))
  for (const path of paths) {
    const tree = imageTree(path)
    if (tree) trees.add(tree)
  }
  return trees
}

type Filesystem = Pick<RuntimeFilesystem, 'root'>
type Entry = Awaited<ReturnType<RootedFilesystem['stat']>>
const GUEST_UID = 1000
const PROFILE = FASTFETCH_CONFIG_PATH.slice(1)
const PROFILE_NAME = FASTFETCH_CONFIG_PATH.slice(FASTFETCH_CONFIG_MOUNT.length + 1)
const parents = FASTFETCH_CONFIG_MOUNT.slice(1)
  .split('/')
  .map((name, i, parts) => ({
    name,
    path: parts.slice(0, i + 1).join('/'),
  }))

function masked(path: string, entry: Entry | undefined) {
  return path === parents[0]!.path && entry?.kind === Kind.Directory && entry.uid === GUEST_UID
}

async function verifyProfile(root: RootedFilesystem) {
  for (const { path } of parents) {
    const entry = await stat(root, path)
    if (masked(path, entry)) return
    if (!owned(entry, Kind.Directory, Mode.Executable)) throw conflict(path)
  }
  await fixed(root, PROFILE, false)
}

// Mutate only through checked, entry-bound parents. Recheck the parent handle after opening
// each child by absolute path so a moved /etc cannot redirect the next write.
async function updateProfile(
  fs: Filesystem,
  root: RootedFilesystem,
  create: boolean,
  level = 0,
): Promise<void> {
  const parent = parents[level]
  if (!parent) {
    if (create) return fixed(root, PROFILE, true, PROFILE_NAME)
    return removePointer(root, PROFILE, PROFILE_NAME)
  }
  const { name, path } = parent
  const entry = await stat(root, name)
  if (!entry && create) await root.mkdir(name, { mode: Mode.Executable })
  if (!entry && !create) return
  if (entry && entry.kind !== Kind.Directory) {
    if (!create) return
    throw conflict(path)
  }
  const child = await fs.root('/' + path, { ...ROOT_OPTIONS, binding: 'entry' })
  try {
    const self = await child.stat('.', { follow: false })
    if (masked(path, self)) return
    if (
      !owned(self, Kind.Directory, Mode.Executable) ||
      (await stat(root, name))?.version.file !== self.version.file
    ) {
      if (!create) return
      throw conflict(path)
    }
    await updateProfile(fs, child, create, level + 1)
  } finally {
    await child.close()
  }
}

export async function imageLinks(
  root: RootedFilesystem,
  record: Manifest,
  createWith?: Filesystem,
) {
  for (const path of imageTrees(record)) await fixed(root, path, Boolean(createWith))
  if (!record.payloads[FASTFETCH_CONFIG_KEY]) return
  if (!createWith) return verifyProfile(root)
  await updateProfile(createWith, root, true)
}

/** Recovery can leave a pointer to a payload that the selected generation doesn't have. */
export async function retireImageLinks(
  fs: Filesystem,
  root: RootedFilesystem,
  selected: Manifest | undefined,
  profileChanged: boolean,
) {
  const kept = selected && imageTrees(selected)
  const candidates = OPTIONAL_TREES.concat(await sharedPointers(root))
  for (const path of candidates) {
    if (path === ZONES || kept?.has(path)) continue
    await removePointer(root, path)
  }
  if (profileChanged && !selected?.payloads[FASTFETCH_CONFIG_KEY]) await retireProfile(fs, root)
}

async function sharedPointers(root: RootedFilesystem) {
  const paths: string[] = []
  for await (const page of root.readdir(SHARED)) {
    for (const entry of page) {
      const path = entry.kind === Kind.Link ? sharedPath(entry.name) : undefined
      if (path) paths.push(path)
    }
  }
  return paths
}

// A guest can create names that never came from a catalog.
function sharedPath(name: Uint8Array) {
  try {
    return SHARED + '/' + decode(name)
  } catch {
    return undefined
  }
}

async function removePointer(root: RootedFilesystem, path: string, name = path) {
  const entry = await stat(root, name)
  if (!entry || !owned(entry, Kind.Link) || !(await pointsTo(root, name, path))) return
  await root.unlink(name, { ifVersion: entry.version })
}

// A replacement before readlink or conditional unlink is no longer ours. Storage failures
// must still leave the journal in place for a later attempt.
const changedEntry = new Set<unknown>([
  Errno.ENOENT,
  Errno.ENOTDIR,
  Errno.ELOOP,
  Errno.EXDEV,
  Errno.EINVAL,
  Errno.EISDIR,
  Errno.ESTALE,
])

async function retireProfile(fs: Filesystem, root: RootedFilesystem) {
  try {
    if (!owned(await stat(root, PROFILE), Kind.Link)) return
    await updateProfile(fs, root, false)
  } catch (error) {
    if (!changedEntry.has(errno(error))) throw error
  }
}
