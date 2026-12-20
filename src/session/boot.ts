import type { Runtime, RuntimeFilesystem } from '@waffle-os/runtime'
import { imagePath, Mode, PYTHON, type Image, type Manifest } from './catalog'
import { rooted } from './disk'
import type { Library } from './download'
import { writeEtc } from './etc'
import { checkMembership, inspect, readManifest, reusable } from './inventory'
import { management, recover, selection } from './ownership'
import { pendingPrograms } from './pending'
import { publish, settle, type Scan } from './publisher'
import { prepare, storageInfo } from './storage'

function previousLibrary(previous: Manifest, image: Image, scan: Scan): Library | undefined {
  if (previous.archive !== image.archive.sha256) return
  const files = previous.files.filter((file) => file.mode === Mode.Data)
  if (
    files.length !== image.archive.payloadFiles ||
    !files.every((file) => scan.verified.has(file.path))
  )
    return
  return { files }
}

async function upgrade(
  fs: RuntimeFilesystem,
  image: Image,
  signal: AbortSignal,
  previous?: Manifest,
) {
  const scan = previous && (await rooted(fs, (root) => inspect(root, previous, signal)))
  const unit = image.units.find((unit) => unit.name === PYTHON)
  const library = unit && previous && scan && previousLibrary(previous, image, scan)
  // A library-only update needs a pending executable until the archive is published.
  // Keep the verified local bytes for that fill instead of downloading Python again.
  let python: Uint8Array | undefined
  if (unit && previous && !library && reusable(scan?.verified.get(unit.file.path), unit.file)) {
    const path = imagePath(previous.generation) + unit.file.path
    python = await rooted(
      fs,
      async (root) => (await root.readFile(path, { maxBytes: unit.file.bytes })).bytes,
    )
  }
  const { record, pending } = await publish(fs, {
    image,
    previous,
    signal,
    scan,
    python,
    library,
    live: false,
  })
  await settle(fs, record, signal)
  const held = await rooted(fs, (root) => management(root, record.generation))
  return { record, held, pending }
}

export async function bootImage(
  runtime: Runtime,
  image: Image,
  signal: AbortSignal,
  pinned: Manifest | undefined,
  mayInitializeHome: () => boolean,
) {
  await prepare(runtime, signal, () => (mayInitializeHome() ? image.homeDefault : undefined))
  const storage = await storageInfo(globalThis.navigator?.storage)
  signal.throwIfAborted()
  const fs = runtime.filesystem
  let { record, held } = await rooted(fs, async (root) => {
    const { id } = await selection(root, !pinned)
    const current = id ? await readManifest(root, id) : undefined
    if (pinned && JSON.stringify(pinned) !== JSON.stringify(current))
      throw new Error('System image changed during reset.')
    await recover(root, id, signal)
    const held = await management(root, id)
    return { record: current, held }
  })
  let pending
  if (record?.image === image.id) {
    checkMembership(record, image)
    const selected = record
    if (selected.installed.length === image.units.length)
      pending = await rooted(fs, (root) => pendingPrograms(root, image, selected, signal))
  }
  if (!record || !pending) {
    if (pinned) throw new Error('Cannot upgrade during reset.')
    const next = await upgrade(fs, image, signal, record)
    record = next.record
    held = next.held
    pending = next.pending
  }
  await writeEtc(fs, image.release, signal)
  signal.throwIfAborted()
  return { record, held, storage, pending }
}
