import type { RootedFilesystem, RuntimeFilesystem } from '@waffle-os/runtime'
import {
  BOOT_CRITICAL_FAMILIES,
  CURRENT,
  imagePath,
  dirs,
  Mode,
  ROOT_MOUNT,
  STAMP,
  type FileRecord,
  type Image,
  type Manifest,
  type Unit,
} from './catalog'
import { COMMITTED, conflict, DURABLE, encode, rooted, sync, write } from './disk'
import { sharedLinks } from './image-links'
import {
  inspect,
  reusable,
  validInventory,
  verifiedProfile,
  type DirectoryVersions,
} from './inventory'
import { draftPath, hold, pin, recover, reserve, selection, target } from './ownership'
import { pendingPrograms } from './pending'
import { download, fetchUnit, SLOTS, type HydratedPayload } from './download'
import type { FetchFile } from './load'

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
  payloads?: readonly HydratedPayload[]
  existingByUnit?: ReadonlyMap<string, Uint8Array>
  request?: FetchFile
}

export function reusablePayloads(previous: Manifest, image: Image, scan: Scan): HydratedPayload[] {
  const previousPayloads = previous.payloads
  const allowedKeys = new Set(image.units.flatMap((unit) => unit.payloads))
  const reused: HydratedPayload[] = []
  for (const [key, descriptor] of Object.entries(image.payloads)) {
    if (!allowedKeys.has(key) || previousPayloads[key] !== descriptor.sha256) continue
    const prefix = descriptor.mountPath === ROOT_MOUNT ? '/' : descriptor.mountPath + '/'
    const files = previous.files.filter((file) => file.payload === key)
    const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0)
    const valid =
      files.length === descriptor.payloadFiles &&
      totalBytes === descriptor.payloadBytes &&
      files.every(
        (file) =>
          file.mode === Mode.Data && file.path.startsWith(prefix) && scan.verified.has(file.path),
      )
    if (!valid) continue
    reused.push({ key, sha256: descriptor.sha256, files })
  }
  return reused
}

async function bootFiles({ image, signal, request }: Plan, scan?: Scan) {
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
      const bytes = await download(image.urls[unit.name]!, unit.file.bytes, joined, { request })
      const payload = await fetchUnit(image, unit, joined, [], bytes)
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

interface ResolvedGeneration {
  readonly record: Manifest
  readonly members: ReadonlyMap<string, Uint8Array>
  readonly hydratedKeys: ReadonlySet<string>
}

function collectPayloadFiles(
  image: Image,
  byKey: ReadonlyMap<string, HydratedPayload>,
): {
  readonly payloadMap: Record<string, string>
  readonly payloadFiles: FileRecord[]
  readonly members: Map<string, Uint8Array>
} {
  const payloadMap: Record<string, string> = {}
  const payloadFiles: FileRecord[] = []
  const members = new Map<string, Uint8Array>()
  for (const key of Object.keys(image.payloads)) {
    const hydrated = byKey.get(key)
    if (!hydrated) continue
    payloadMap[key] = hydrated.sha256
    for (const file of hydrated.files) {
      if (file.payload !== key) throw conflict(file.path.slice(1))
      payloadFiles.push(file)
      const bytes = hydrated.members?.get(file.path)
      if (bytes) members.set(file.path, bytes)
    }
  }
  return { payloadMap, payloadFiles, members }
}

function resolveGeneration(plan: Plan, generation: string, scan?: Scan): ResolvedGeneration {
  const byKey = new Map<string, HydratedPayload>()
  if (plan.live && plan.previous && scan) {
    for (const reused of reusablePayloads(plan.previous, plan.image, scan)) {
      byKey.set(reused.key, reused)
    }
  }
  for (const hydrated of plan.payloads ?? []) {
    const descriptor = plan.image.payloads[hydrated.key]
    if (!descriptor || descriptor.sha256 !== hydrated.sha256) throw conflict(hydrated.key)
    byKey.set(hydrated.key, hydrated)
  }
  const { payloadMap, payloadFiles, members } = collectPayloadFiles(plan.image, byKey)
  const files = plan.image.units.map((u) => u.file).concat(payloadFiles)
  const links = plan.image.units.flatMap((u) => u.links)
  const record: Manifest = {
    generation,
    image: plan.image.id,
    installed: plan.image.units.map((u) => u.name),
    files,
    links,
    payloads: payloadMap,
  }
  if (!validInventory(record)) throw conflict(imagePath(generation))
  return { record, members, hydratedKeys: new Set(Object.keys(payloadMap)) }
}

function linkSource(
  unitByFilePath: ReadonlyMap<string, Unit>,
  hydratedKeys: ReadonlySet<string>,
  scan: Scan,
  file: FileRecord,
  boot: ReadonlyMap<string, Uint8Array>,
) {
  const pending = scan.pending.get(file.path)
  if (pending && reusable(pending, file) && !boot.has(file.path)) return pending.path
  // Required payloads must be in place before even an unchanged executable can run.
  const unit = unitByFilePath.get(file.path)
  if (unit && unit.payloads.some((key) => !hydratedKeys.has(key))) return
  const verified = scan.verified.get(file.path)
  if (verified && reusable(verified, file)) return verified.path
}

async function materialize(
  root: RootedFilesystem,
  plan: Plan,
  resolved: ResolvedGeneration,
  boot: ReadonlyMap<string, Uint8Array>,
  scan?: Scan,
) {
  const { signal, previous, image } = plan
  const { record, members, hydratedKeys } = resolved
  const draft = draftPath(record.generation)
  const unitByFilePath = new Map(image.units.map((unit) => [unit.file.path, unit]))
  for (const path of dirs(record.files, record.links)) {
    signal.throwIfAborted()
    await root.mkdir(draft + path, { mode: Mode.Executable })
  }
  let count = 0
  let dirty = 0
  for (const file of record.files) {
    signal.throwIfAborted()
    const data = boot.get(file.path) ?? members.get(file.path)
    const source = scan && linkSource(unitByFilePath, hydratedKeys, scan, file, boot)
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
    await root.link(draft + alias.target, draft + alias.path)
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
  await sharedLinks(root, record, fs)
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
    await recover(fs, root, prior, signal)
    // A previous cleanup may have removed its intent but failed the final sync.
    await sync(root)
    const scan =
      plan.scan ?? (previous ? await inspect(root, previous, plan.image, signal) : undefined)
    const resolved = resolveGeneration(plan, id, scan)
    const boot = await bootFiles(plan, scan)
    signal.throwIfAborted()
    try {
      await reserve(root, resolved.record, signal, previous)
      const record = await materialize(root, plan, resolved, boot, scan)
      signal.throwIfAborted()
      await root.rename(draftPath(id), imagePath(id), { noReplace: true })
      signal.throwIfAborted()
      await sync(root)
      signal.throwIfAborted()
      const pending = await pendingPrograms(root, plan.image, record, signal, plan.existingByUnit)
      if (!pending || !(await verifiedProfile(root, plan.image, record)))
        throw conflict(imagePath(id))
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
      await recover(fs, root, prior, signal)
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
    await recover(fs, root, record.generation, signal, recheck)
  })
}
