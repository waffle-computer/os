import type { RootedFilesystem } from '@waffle-os/runtime'
import { CURRENT, OPTIONAL_TREES, SHARED, TREES, USR, ZONES, type Manifest } from './catalog'
import { conflict, decode, directory, Kind, link, owned, stat } from './disk'

const pointer = (name: string) => '/' + CURRENT + '/' + name

async function fixed(root: RootedFilesystem, path: string, create: boolean) {
  const entry = await stat(root, path)
  if (entry?.kind === Kind.Link) {
    if ((await link(root, path))?.target !== pointer(path)) throw conflict(path)
    return
  }
  if (!create || entry) throw conflict(path)
  await root.symlink(pointer(path), path)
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

export async function imageLinks(root: RootedFilesystem, record: Manifest, create: boolean) {
  for (const path of imageTrees(record)) await fixed(root, path, create)
}

/** Recovery can leave a pointer to a folder that the selected generation doesn't have. */
export async function retireImageLinks(root: RootedFilesystem, selected?: Manifest) {
  const kept = selected && imageTrees(selected)
  const candidates = OPTIONAL_TREES.concat(await sharedPointers(root))
  for (const path of candidates) {
    if (path === ZONES || kept?.has(path)) continue
    await removePointer(root, path)
  }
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

async function removePointer(root: RootedFilesystem, path: string) {
  const entry = await stat(root, path)
  if (!owned(entry, Kind.Link)) return
  const current = await link(root, path)
  if (current?.target === pointer(path)) await root.unlink(path, { ifVersion: current.version })
}
