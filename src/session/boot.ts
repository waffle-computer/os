import type { Runtime, RuntimeFilesystem } from '@waffle-os/runtime'
import { Mode, PYTHON, type Image, type Manifest } from './catalog'
import { rooted } from './disk'
import { fetchUnit, SLOTS, type Payload } from './download'
import { checkMembership, inspect, readManifest } from './inventory'
import { management, recover, selection } from './ownership'
import { publish, settle } from './publisher'
import { prepare, storageInfo } from './storage'
import { Stage, type BootEvent } from './state'

type Report = (event: BootEvent) => void
async function upgrade(
  fs: RuntimeFilesystem,
  image: Image,
  previous: Manifest,
  signal: AbortSignal,
  report?: Report,
) {
  const progress = (detail: string) =>
    report?.({ stage: Stage.Upgrade, release: image.release, detail })
  progress('Checking installed files')
  const scan = await rooted(fs, (root) => inspect(root, previous, signal))
  for (const path of scan.paths) progress('Keeping edited file ' + path)
  const library = previous.files.filter((file) => file.mode === Mode.Data)
  const reusable =
    previous.archive === image.archive.sha256 &&
    library.length === image.archive.payloadFiles &&
    library.every((file) => scan.verified.has(file.path))
  const additions: Payload[] = []
  const queue = image.units.slice()
  const stop = new AbortController()
  const joined = AbortSignal.any([signal, stop.signal])
  async function worker() {
    while (queue.length && !joined.aborted) {
      const unit = queue.shift()!
      const reuse = reusable && unit.name === PYTHON ? library : undefined
      additions.push(await fetchUnit(image, unit, joined, scan.verified, reuse))
      progress('Installing ' + additions.length + '/' + image.units.length)
    }
  }
  await Promise.allSettled(
    Array.from({ length: SLOTS }, () => worker().catch((error) => stop.abort(error))),
  )
  joined.throwIfAborted()
  progress('Publishing system image')
  return publish(fs, { image, previous, signal, scan, additions })
}

export async function bootImage(
  runtime: Runtime,
  image: Image,
  signal: AbortSignal,
  report?: Report,
  pinned?: Manifest,
) {
  await prepare(runtime, signal)
  const storage = await storageInfo(globalThis.navigator?.storage)
  signal.throwIfAborted()
  report?.({ stage: Stage.Storage, storage })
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
  if (record?.image === image.id) checkMembership(record, image)
  else {
    if (pinned) throw new Error('Cannot upgrade during reset.')
    record = record
      ? await upgrade(fs, image, record, signal, report)
      : await publish(fs, { image, signal, additions: [] })
    await settle(fs, record, signal)
    const selected = record.generation
    held = await rooted(fs, (root) => management(root, selected))
  }
  signal.throwIfAborted()
  report?.({
    stage: Stage.Image,
    installed: record.installed.length,
    total: image.units.length,
    held,
  })
  return { record, held, storage }
}
