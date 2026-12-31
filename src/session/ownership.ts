import type { RootedFilesystem } from '@waffle-os/runtime'
import {
  CONTROL,
  CURRENT,
  IMAGES,
  imagePath,
  LEGACY_TREES,
  Mode,
  SBIN,
  TREES,
  type Manifest,
} from './catalog'
import {
  COMMITTED,
  conflict,
  directory,
  Kind,
  link,
  names,
  owned,
  removeTree,
  stat,
  sync,
} from './disk'
import {
  directoriesChanged,
  generationPattern,
  inspect,
  readManifest,
  type DirectoryVersions,
} from './inventory'

const PENDING = CONTROL + '/pending'
const HOLD = 'hold-'
const RETIRING = 'retiring-'
const retiring = (id: string) => CONTROL + '/' + RETIRING + id
const DRAFT = 'draft-'
const EMPTY = '-'
const holdPath = (id: string) => CONTROL + '/' + HOLD + id
export const draftPath = (id: string) => CONTROL + '/' + DRAFT + id
export const target = (id: string) => 'images/' + id
const pointer = (name: string) => '/' + CURRENT + '/' + name

async function fixed(
  root: RootedFilesystem,
  path: string,
  create: boolean,
  allowEmptyDir: boolean,
): Promise<boolean> {
  const entry = await stat(root, path)
  if (entry?.kind === Kind.Link) {
    if ((await link(root, path))?.target !== pointer(path)) throw conflict(path)
    return false
  }
  if (!create) throw conflict(path)
  if (entry) {
    if (!allowEmptyDir || entry.kind !== Kind.Directory || (await names(root, path)).length) {
      throw conflict(path)
    }
    await root.rmdir(path)
  }
  await root.symlink(pointer(path), path)
  return true
}

function parseCurrentId(current: Awaited<ReturnType<typeof link>>): string | undefined {
  if (!current) return undefined
  const id = current.target.split('/').at(-1)
  if (!id || !generationPattern.test(id) || current.target !== target(id)) throw conflict(CURRENT)
  return id
}

export async function selection(root: RootedFilesystem, bootstrap = false) {
  await directory(root, CONTROL, bootstrap)
  await directory(root, IMAGES, bootstrap)
  const current = await link(root, CURRENT)
  const id = parseCurrentId(current)
  let migrated = false
  for (const path of TREES) {
    const fresh = bootstrap && !current
    const migrateSbin = bootstrap && Boolean(current) && path === SBIN
    const created = await fixed(root, path, fresh || migrateSbin, fresh)
    if (created && migrateSbin) migrated = true
  }
  if (migrated) await sync(root)
  return { id, version: current?.version }
}

/**
 * Read-only validation before an offline `/home/user` reset. Accepts blank and pre-`.waffle`
 * disks, committed generations (including pre-`/sbin` workspaces without mutating `/sbin`), and
 * interrupted first bootstraps while rejecting malformed control or fixed-tree entries.
 */
export async function validateOfflineWorkspace(
  root: RootedFilesystem,
): Promise<{ readonly initialized: boolean }> {
  if (!(await stat(root, CONTROL))) return { initialized: false }
  await directory(root, CONTROL, false)
  const id = parseCurrentId(await link(root, CURRENT))
  if (id) {
    await directory(root, IMAGES, false)
    for (const path of LEGACY_TREES) await fixed(root, path, false, false)
    if (await stat(root, SBIN)) await fixed(root, SBIN, false, false)
    await readManifest(root, id)
    return { initialized: true }
  }
  if (await stat(root, IMAGES)) await directory(root, IMAGES, false)
  for (const path of TREES) {
    if (await stat(root, path)) await fixed(root, path, false, false)
  }
  return { initialized: true }
}

export async function pin(root: RootedFilesystem, record?: Manifest) {
  const current = await selection(root)
  if (current.id !== record?.generation) throw conflict(CURRENT)
  if (current.id && JSON.stringify(await readManifest(root, current.id)) !== JSON.stringify(record))
    throw conflict(CURRENT)
  return current
}

async function journal(root: RootedFilesystem) {
  const pending = await link(root, PENDING)
  if (!pending) return
  const [id, prior, ...extra] = pending.target.split('/')
  if (
    !id ||
    !generationPattern.test(id) ||
    !prior ||
    extra.length ||
    prior === id ||
    (prior !== EMPTY && !generationPattern.test(prior))
  )
    throw conflict(PENDING)
  return { id, prior: prior === EMPTY ? undefined : prior }
}

export async function reserve(
  root: RootedFilesystem,
  id: string,
  signal: AbortSignal,
  prior?: string,
) {
  if ((await stat(root, draftPath(id))) || (await stat(root, imagePath(id))))
    throw conflict(imagePath(id))
  signal.throwIfAborted()
  await root.symlink(id + '/' + (prior ?? EMPTY), PENDING)
  await sync(root)
  signal.throwIfAborted()
  await root.mkdir(draftPath(id), { mode: Mode.Private })
}

export async function hold(root: RootedFilesystem, id: string) {
  await root.symlink(target(id), holdPath(id))
  await sync(root)
}

async function identify(root: RootedFilesystem, id: string) {
  if (!generationPattern.test(id) || (await link(root, holdPath(id)))?.target !== target(id))
    throw conflict(holdPath(id))
}

async function reap(root: RootedFilesystem, path: string, signal: AbortSignal) {
  const entry = await stat(root, path)
  if (!entry) return
  if (!owned(entry, Kind.Directory)) throw conflict(path)
  try {
    await removeTree(root, path, signal)
    await sync(root)
  } catch (error) {
    throw new Error('Failed to reclaim /' + path, { cause: error })
  }
}

// Only the durable intent can authorize deletion. Keep it until the deletion itself is durable.
export async function recover(
  root: RootedFilesystem,
  selected: string | undefined,
  signal: AbortSignal,
  recheck?: DirectoryVersions,
) {
  const pending = await journal(root)
  if (!pending) return
  const { id, prior } = pending
  signal.throwIfAborted()
  const result = await root.reconcile(id)
  if (result.status === COMMITTED && selected !== id) throw conflict(CURRENT)
  signal.throwIfAborted()
  if (selected === id) {
    await sync(root)
    await readManifest(root, id)
    // Only the live publisher can supply the clean scan for this switch.
    if (prior && recheck) {
      if (!recheck.has(imagePath(prior))) throw conflict(PENDING)
      await identify(root, prior)
      if (result.status === COMMITTED && !(await directoriesChanged(root, recheck, signal)))
        await beginRetirement(root, prior, signal)
    } else if (prior && !(await link(root, holdPath(prior)))) {
      await reap(root, imagePath(prior), signal)
    }
  } else {
    if (selected !== prior) throw conflict(CURRENT)
    await reap(root, draftPath(id), signal)
    await reap(root, imagePath(id), signal)
    if (prior && (await link(root, holdPath(prior)))) {
      await identify(root, prior)
      await root.unlink(holdPath(prior))
    }
  }
  signal.throwIfAborted()
  await root.unlink(PENDING)
  try {
    await sync(root)
  } catch (cause) {
    throw new Error('Could not sync removal of /' + PENDING, { cause })
  }
}

export async function management(root: RootedFilesystem, selected: string | undefined) {
  const held: string[] = []
  for (const name of await names(root, CONTROL)) {
    if (CONTROL + '/' + name === CURRENT || CONTROL + '/' + name === IMAGES) continue
    if (name.startsWith(RETIRING)) {
      await identify(root, name.slice(RETIRING.length))
      continue
    }
    if (!name.startsWith(HOLD)) throw conflict(CONTROL + '/' + name)
    const id = name.slice(HOLD.length)
    await identify(root, id)
    if (id === selected) throw conflict(holdPath(id))
    held.push(id)
  }
  for (const id of await names(root, IMAGES)) {
    if (id !== selected && !held.includes(id)) throw conflict(imagePath(id))
  }
  return held
}

export type Confirmation = (paths: string[]) => Promise<boolean>
export async function reviewRetirement(
  root: RootedFilesystem,
  record: Manifest,
  id: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  await pin(root, record)
  if (id === record.generation) throw conflict(CURRENT)
  await identify(root, id)
  if (!(await stat(root, imagePath(id)))) return
  const { paths, fingerprint } = await inspect(root, await readManifest(root, id), signal)
  return { paths: paths.map((path) => '/' + imagePath(id) + path), fingerprint }
}

export async function retire(
  root: RootedFilesystem,
  record: Manifest,
  id: string,
  signal: AbortSignal,
  fingerprint: string | undefined,
) {
  const current = await reviewRetirement(root, record, id, signal)
  if (current?.fingerprint !== fingerprint) throw new Error('Files changed. Review them again.')
  if (!current) return finishRetirement(root, id, signal)
  return beginRetirement(root, id, signal)
}

async function beginRetirement(root: RootedFilesystem, id: string, signal: AbortSignal) {
  signal.throwIfAborted()
  await root.rename(imagePath(id), retiring(id), { noReplace: true })
  await sync(root)
  return finishRetirement(root, id, signal)
}

async function finishRetirement(root: RootedFilesystem, id: string, signal: AbortSignal) {
  await reap(root, retiring(id), signal)
  await sync(root)
  await root.unlink(holdPath(id))
  await sync(root)
}
