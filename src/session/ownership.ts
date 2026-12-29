import type { RootedFilesystem, RuntimeFilesystem } from '@waffle-os/runtime'
import {
  CONTROL,
  CURRENT,
  FASTFETCH,
  FASTFETCH_CONFIG_KEY,
  IMAGES,
  imagePath,
  Mode,
  type Image,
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
import { fixedLinks, retireSharedLinks, sharedLinks } from './image-links'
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
  await fixedLinks(root, bootstrap && !current)
  return { id, version: current?.version }
}

/** Check the selected image or interrupted bootstrap before an offline home reset. */
export async function validateOfflineWorkspace(
  root: RootedFilesystem,
): Promise<{ readonly initialized: boolean }> {
  if (!(await stat(root, CONTROL))) return { initialized: false }
  await directory(root, CONTROL, false)
  const id = parseCurrentId(await link(root, CURRENT))
  if (id) {
    await directory(root, IMAGES, false)
    await fixedLinks(root, false)
    await selectedManifest(root, id)
    return { initialized: true }
  }
  if (await stat(root, IMAGES)) await directory(root, IMAGES, false)
  await fixedLinks(root, false, true)
  return { initialized: true }
}

export async function selectedManifest(root: RootedFilesystem, id: string) {
  const record = await readManifest(root, id)
  await sharedLinks(root, record)
  return record
}

export async function pin(root: RootedFilesystem, record?: Manifest) {
  const current = await selection(root)
  if (current.id !== record?.generation) throw conflict(CURRENT)
  if (
    current.id &&
    JSON.stringify(await selectedManifest(root, current.id)) !== JSON.stringify(record)
  )
    throw conflict(CURRENT)
  return current
}

async function journal(root: RootedFilesystem) {
  const pending = await link(root, PENDING)
  if (!pending) return
  const [id, prior, change, ...extra] = pending.target.split('/')
  if (
    !id ||
    !generationPattern.test(id) ||
    !prior ||
    extra.length ||
    (change !== undefined && change !== FASTFETCH) ||
    prior === id ||
    (prior !== EMPTY && !generationPattern.test(prior))
  )
    throw conflict(PENDING)
  return { id, prior: prior === EMPTY ? undefined : prior, profileChanged: change === FASTFETCH }
}

export async function reserve(
  root: RootedFilesystem,
  record: Manifest,
  signal: AbortSignal,
  previous?: Manifest,
) {
  const id = record.generation
  if ((await stat(root, draftPath(id))) || (await stat(root, imagePath(id))))
    throw conflict(imagePath(id))
  signal.throwIfAborted()
  // Recovery can retry after the discarded generation and its manifest are gone.
  const change =
    Boolean(previous?.payloads[FASTFETCH_CONFIG_KEY]) !==
    Boolean(record.payloads[FASTFETCH_CONFIG_KEY])
  const intent = id + '/' + (previous?.generation ?? EMPTY)
  await root.symlink(change ? intent + '/' + FASTFETCH : intent, PENDING)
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
  fs: Pick<RuntimeFilesystem, 'root'>,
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
  const active = selected ? await selectedManifest(root, selected) : undefined
  if (selected === id) {
    await sync(root)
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
  await retireSharedLinks(fs, root, active, pending.profileChanged)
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
  image: Image,
  record: Manifest,
  id: string,
  signal: AbortSignal,
) {
  await pin(root, record)
  if (id === record.generation) throw conflict(CURRENT)
  await identify(root, id)
  if (!(await stat(root, imagePath(id)))) return
  const previous = await readManifest(root, id)
  const { paths, fingerprint } = await inspect(root, previous, image, signal)
  return { paths: paths.map((path) => '/' + imagePath(id) + path), fingerprint }
}

export async function retire(
  root: RootedFilesystem,
  image: Image,
  record: Manifest,
  id: string,
  signal: AbortSignal,
  fingerprint: string | undefined,
) {
  const recheck = await reviewRetirement(root, image, record, id, signal)
  if (fingerprint !== recheck?.fingerprint) throw new Error('Files changed. Review them again.')
  if (!recheck) return finishRetirement(root, id, signal)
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
