import type { RootedFilesystem, RuntimeFilesystem } from '@waffle-os/runtime'
import {
  CURRENT,
  imagePath,
  materializeDirs,
  Link,
  Mode,
  STAMP,
  type FileRecord,
  type Image,
  type Manifest,
} from './catalog'
import { COMMITTED, conflict, DURABLE, encode, rooted, sync, write } from './disk'
import { inspect, type DirectoryVersions } from './inventory'
import { draftPath, hold, pin, recover, reserve, selection, target } from './ownership'
import type { Payload } from './download'

// Bound both metadata churn (stdlib) and dirty executable bytes before an idle handoff.
const CHECKPOINT_FILES = 64
const CHECKPOINT_BYTES = 4 * 1024 * 1024
export class Uncertain extends Error {}
export type Scan = Awaited<ReturnType<typeof inspect>>
export interface Plan {
  image: Image
  previous?: Manifest
  additions: readonly Payload[]
  signal: AbortSignal
  scan?: Scan
  live?: boolean
}

function contents(plan: Plan, id: string) {
  const { image, previous, additions } = plan
  const fresh = previous?.image !== image.id
  const names = new Set(fresh ? [] : previous.installed)
  const sources = new Map<string, Uint8Array>()
  let library = fresh ? undefined : previous.files.filter((file) => file.mode === Mode.Data)
  for (const payload of additions) {
    names.add(payload.unit.name)
    if (payload.bytes) sources.set(payload.unit.file.path, payload.bytes)
    if (payload.library) library = payload.library
    for (const [path, bytes] of payload.members ?? []) sources.set('/' + path, bytes)
  }
  const units = image.units.filter((unit) => names.has(unit.name))
  const record: Manifest = {
    generation: id,
    image: image.id,
    installed: units.map((u) => u.name),
    files: units.map((u) => u.file).concat(library ?? []),
    links: units.flatMap((u) => u.links),
    archive: library?.length ? image.archive.sha256 : undefined,
  }
  return { record, sources }
}

async function materialize(
  root: RootedFilesystem,
  plan: Plan,
  id: string,
  verified: Map<string, FileRecord>,
) {
  const { signal, previous } = plan
  const { record, sources } = contents(plan, id)
  const draft = draftPath(id)
  for (const path of materializeDirs(record.files, record.links)) {
    signal.throwIfAborted()
    await root.mkdir(draft + path, { mode: Mode.Executable })
  }
  let count = 0
  let dirty = 0
  for (const file of record.files) {
    signal.throwIfAborted()
    const source = verified.get(file.path)
    const data = sources.get(file.path)
    if (previous && source?.sha256 === file.sha256 && source.mode === file.mode)
      await root.link(imagePath(previous.generation) + file.path, draft + file.path)
    else if (data) {
      await write(root, draft + file.path, data, file.mode, signal)
      dirty += file.bytes
    } else throw conflict(file.path.slice(1))
    if (++count < CHECKPOINT_FILES && dirty < CHECKPOINT_BYTES) continue
    signal.throwIfAborted()
    await sync(root)
    count = 0
    dirty = 0
  }
  for (const alias of record.links) {
    signal.throwIfAborted()
    if (alias.kind === Link.Hard) await root.link(draft + alias.target, draft + alias.path)
    else await root.symlink(alias.target, draft + alias.path)
  }
  await write(root, draft + '/' + STAMP, encode(JSON.stringify(record)), Mode.Data, signal)
  await root.chmod(draft, Mode.Executable)
  signal.throwIfAborted()
  await sync(root)
  return record
}

async function switchImage(
  fs: RuntimeFilesystem,
  root: RootedFilesystem,
  record: Manifest,
  plan: Plan,
) {
  const { version } = await pin(root, plan.previous)
  const operation = record.generation
  const condition = version ? { ifVersion: version } : { exclusive: true as const }
  plan.signal.throwIfAborted()
  try {
    const publication = await root.replaceSymlink(CURRENT, target(operation), {
      operation,
      durability: DURABLE,
      ...condition,
    })
    if (publication.receipt.kind !== DURABLE) throw conflict(CURRENT)
  } catch (error) {
    if (fs.ownershipLost)
      throw new Uncertain('Lost ownership during publication.', { cause: error })
    const committed = await rooted(fs, async (fresh) => {
      const { id } = await selection(fresh)
      const result = await fresh.reconcile(operation)
      if (id === plan.previous?.generation && result.status !== COMMITTED) return false
      await pin(fresh, record)
      await sync(fresh)
      return true
    }).catch((cause) => {
      throw new Uncertain('Reopen to verify the selected image.', { cause })
    })
    if (!committed) throw error
  }
}

export async function publish(fs: RuntimeFilesystem, plan: Plan) {
  let mayHaveSwitched = false
  return rooted(fs, async (root) => {
    const { previous, signal } = plan
    const prior = previous?.generation
    const id = crypto.randomUUID()
    await pin(root, previous)
    await recover(root, prior, signal)
    // A previous cleanup may have removed its intent but failed the final sync.
    await sync(root)
    const scan = plan.scan ?? (previous ? await inspect(root, previous, signal) : undefined)
    signal.throwIfAborted()
    try {
      await reserve(root, id, signal, prior)
      const record = await materialize(root, plan, id, scan?.verified ?? new Map())
      signal.throwIfAborted()
      await root.rename(draftPath(id), imagePath(id), { noReplace: true })
      signal.throwIfAborted()
      await sync(root)
      signal.throwIfAborted()
      // A guest can still replace a name until CURRENT switches. Recovery must
      // keep the old image even if we never hear back from replaceSymlink.
      if (prior && (plan.live || scan?.paths.length)) await hold(root, prior)
      const recheck = plan.live && !scan?.paths.length ? scan?.directories : undefined
      await switchImage(fs, root, record, plan)
      mayHaveSwitched = true
      return { record, recheck }
    } catch (error) {
      mayHaveSwitched ||= error instanceof Uncertain
      if (signal.aborted || fs.ownershipLost || mayHaveSwitched) throw error
      await pin(root, previous)
      await recover(root, prior, signal)
      throw error
    }
  }).catch((cause) => {
    // Closing the publication handle can fail after the durable switch.
    if (!mayHaveSwitched || cause instanceof Uncertain) throw cause
    throw new Uncertain('Reopen to verify the selected image.', { cause })
  })
}

export async function settle(
  fs: RuntimeFilesystem,
  record: Manifest,
  signal: AbortSignal,
  recheck?: DirectoryVersions,
) {
  await rooted(fs, async (root) => {
    await pin(root, record)
    await recover(root, record.generation, signal, recheck)
  })
}
