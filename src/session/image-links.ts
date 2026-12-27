import type { RootedFilesystem } from '@waffle-os/runtime'
import { CURRENT, SHARED, TREES, USR, ZONES, type Manifest } from './catalog'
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

/** A package may own /usr/share/name. Its files move together through the current image link. */
function sharedTrees(record: Manifest) {
  const trees = new Set<string>()
  for (const { path } of record.files) {
    if (path.startsWith(prefix)) trees.add(SHARED + '/' + path.slice(prefix.length).split('/')[0])
  }
  return trees
}

export async function sharedLinks(root: RootedFilesystem, record: Manifest, create: boolean) {
  for (const path of sharedTrees(record)) await fixed(root, path, create)
}

/** Recovery can leave a pointer to a payload that the selected generation doesn't have. */
export async function retireSharedLinks(root: RootedFilesystem, selected?: Manifest) {
  const kept = selected && sharedTrees(selected)
  const stale = []
  for await (const page of root.readdir(SHARED)) {
    for (const entry of page) {
      if (entry.kind !== Kind.Link) continue
      const path = sharedPath(entry.name)
      if (!path) continue
      if (path === ZONES || kept?.has(path)) continue
      stale.push(path)
    }
  }
  for (const path of stale) await removePointer(root, path)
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
