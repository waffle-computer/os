import type { Runtime, RuntimeFilesystem } from '@waffle-os/runtime'
import { imagePath, type Image, type Manifest } from './catalog'
import { readImageFile, rooted } from './disk'
import type { FetchFile } from './load'
import { writeEtc } from './etc'
import { checkMembership, inspect, reusable, verifiedProfile } from './inventory'
import { management, recover, selectedManifest, selection } from './ownership'
import { pendingPrograms } from './pending'
import { publish, reusablePayloads, settle, type Scan } from './publisher'
import { prepare } from './storage'

async function cachedUnitBytes(
  fs: RuntimeFilesystem,
  image: Image,
  previous: Manifest,
  scan: Scan,
  reusedKeys: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<Map<string, Uint8Array>> {
  const existingByUnit = new Map<string, Uint8Array>()
  for (const unit of image.units) {
    if (!unit.payloads.some((key) => !reusedKeys.has(key))) continue
    const verified = scan.verified.get(unit.file.path)
    if (!verified || !reusable(verified, unit.file)) continue
    // A payload-only update needs a pending executable until the archive is published.
    // Keep the verified local bytes for that fill instead of downloading the program again.
    const path = imagePath(previous.generation) + verified.path
    const bytes = await rooted(
      fs,
      async (root) => (await readImageFile(root, path, unit.file.bytes, signal)).bytes,
    )
    existingByUnit.set(unit.name, bytes)
  }
  return existingByUnit
}

async function upgrade(
  fs: RuntimeFilesystem,
  image: Image,
  signal: AbortSignal,
  previous?: Manifest,
  request?: FetchFile,
) {
  const scan = previous && (await rooted(fs, (root) => inspect(root, previous, image, signal)))
  const payloads = previous && scan ? reusablePayloads(previous, image, scan) : []
  const reusedKeys = new Set(payloads.map((payload) => payload.key))
  const existingByUnit =
    previous && scan
      ? await cachedUnitBytes(fs, image, previous, scan, reusedKeys, signal)
      : undefined
  const { record, pending } = await publish(fs, {
    image,
    previous,
    signal,
    scan,
    existingByUnit,
    payloads,
    live: false,
    request,
  })
  await settle(fs, record, signal)
  const held = await rooted(fs, (root) => management(root, record.generation))
  return { record, held, pending }
}

interface BootImageOptions {
  readonly pinned?: Manifest
  readonly desktop: boolean
  readonly mayInitializeHome: () => boolean
  readonly onFilesystemReady: () => void
  readonly request?: FetchFile
}

export async function bootImage(
  runtime: Runtime,
  image: Image,
  signal: AbortSignal,
  { pinned, desktop, mayInitializeHome, onFilesystemReady, request }: BootImageOptions,
) {
  await prepare(runtime, signal, () => (mayInitializeHome() ? image : undefined), onFilesystemReady)
  signal.throwIfAborted()
  const fs = runtime.filesystem
  let { record, held } = await rooted(fs, async (root) => {
    const { id } = await selection(root, !pinned)
    const current = id ? await selectedManifest(root, id) : undefined
    if (pinned && JSON.stringify(pinned) !== JSON.stringify(current))
      throw new Error('System image changed during reset.')
    await recover(fs, root, id, signal)
    const held = await management(root, id)
    return { record: current, held }
  })
  let pending
  if (record?.image === image.id) {
    const selected = record
    pending = await rooted(fs, async (root) => {
      if (!(await verifiedProfile(root, image, selected))) return
      checkMembership(selected, image)
      if (selected.installed.length !== image.units.length) return
      return pendingPrograms(root, image, selected, signal)
    })
  }
  if (!record || !pending) {
    if (pinned) throw new Error('Cannot upgrade during reset.')
    const next = await upgrade(fs, image, signal, record, request)
    record = next.record
    held = next.held
    pending = next.pending
  }
  await writeEtc(fs, image.release, signal, desktop)
  signal.throwIfAborted()
  return { record, held, pending }
}
