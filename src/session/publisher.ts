import type { RootedFilesystem, RuntimeFilesystem } from '@waffle-os/runtime'
import {
  BOOT_CRITICAL_FAMILIES,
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
import { inspect, reusable, type DirectoryVersions } from './inventory'
import { draftPath, hold, pin, recover, reserve, selection, target } from './ownership'
import { pendingPrograms } from './pending'
import { fetchUnit, SLOTS, type Library } from './download'

// Bound both metadata churn (stdlib) and dirty executable bytes before an idle handoff.
const CHECKPOINT_FILES = 64
const CHECKPOINT_BYTES = 4 * 1024 * 1024
export class Uncertain extends Error {}
export type Scan = Awaited<ReturnType<typeof inspect>>
type Plan = {
  image: Image
  previous?: Manifest
  signal: AbortSignal
  live: boolean
  scan?: Scan
  library?: Library
  python?: Uint8Array
}

async function bootFiles(image: Image, signal: AbortSignal, scan?: Scan) {
  const boot = new Map<string, Uint8Array>()
  const queue = image.units.filter(
    (unit) =>
      BOOT_CRITICAL_FAMILIES.includes(unit.family) &&
      !reusable(scan?.verified.get(unit.file.path), unit.file),
  )
  const stop = new AbortController()
  const joined = AbortSignal.any([signal, stop.signal])
  async function worker() {
    while (queue.length && !joined.aborted) {
      const unit = queue.shift()!
      const payload = await fetchUnit(image, unit, joined)
      boot.set(unit.file.path, payload.bytes)
    }
  }
  await Promise.allSettled(
    Array.from({ length: Math.min(SLOTS, queue.length) }, () =>
      worker().catch((error) => stop.abort(error)),
    ),
  )
  joined.throwIfAborted()
  return boot
}

function contents({ image, library }: Plan, generation: string): Manifest {
  return {
    generation,
    image: image.id,
    installed: image.units.map((u) => u.name),
    files: image.units.map((u) => u.file).concat(library?.files ?? []),
    links: image.units.flatMap((u) => u.links),
    archive: library ? image.archive.sha256 : undefined,
  }
}

function linkSource(
  plan: Plan,
  scan: Scan,
  file: FileRecord,
  boot: ReadonlyMap<string, Uint8Array>,
) {
  const pending = scan.pending.get(file.path)
  if (pending && reusable(pending, file) && !boot.has(file.path)) return pending.path
  // A new or damaged library must be in place before even an unchanged Python can run.
  if (!plan.library && file.path === plan.image.archive.argv0) return
  const verified = scan.verified.get(file.path)
  if (verified && reusable(verified, file)) return verified.path
}

async function materialize(
  root: RootedFilesystem,
  plan: Plan,
  id: string,
  boot: ReadonlyMap<string, Uint8Array>,
  scan?: Scan,
) {
  const { signal, previous } = plan
  const record = contents(plan, id)
  const draft = draftPath(id)
  for (const path of materializeDirs(record.files, record.links)) {
    signal.throwIfAborted()
    await root.mkdir(draft + path, { mode: Mode.Executable })
  }
  let count = 0
  let dirty = 0
  for (const file of record.files) {
    signal.throwIfAborted()
    const data = boot.get(file.path) ?? plan.library?.members?.get(file.path.slice(1))
    const source = scan && linkSource(plan, scan, file, boot)
    if (previous && source)
      await root.link(imagePath(previous.generation) + source, draft + file.path)
    else if (data) {
      await write(root, draft + file.path, data, file.mode, signal)
      dirty += file.bytes
    } else if (file.mode === Mode.Executable) {
      await root.createPending(draft + file.path, {
        mode: file.mode,
        size: BigInt(file.bytes),
        sha256: file.sha256,
      })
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
    const boot = await bootFiles(plan.image, signal, scan)
    signal.throwIfAborted()
    try {
      await reserve(root, id, signal, prior)
      const record = await materialize(root, plan, id, boot, scan)
      signal.throwIfAborted()
      await root.rename(draftPath(id), imagePath(id), { noReplace: true })
      signal.throwIfAborted()
      await sync(root)
      signal.throwIfAborted()
      const pending = await pendingPrograms(root, plan.image, record, signal, plan.python)
      if (!pending) throw conflict(imagePath(id))
      // A guest can still replace a name until CURRENT switches. Recovery must
      // keep the old image even if we never hear back from replaceSymlink.
      if (prior && (plan.live || scan?.paths.length)) await hold(root, prior)
      const recheck = plan.live && !scan?.paths.length ? scan?.directories : undefined
      await switchImage(fs, root, record, plan)
      mayHaveSwitched = true
      return { record, pending, recheck }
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
