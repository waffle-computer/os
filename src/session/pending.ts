import type { PendingFile, PendingIdentity, RootedFilesystem } from '@waffle-os/runtime'
import {
  BOOT_CRITICAL_FAMILIES,
  imagePath,
  Link,
  type Image,
  type Manifest,
  type Unit,
} from './catalog'
import { DURABLE, Kind, owned, stat } from './disk'

export interface Target {
  identity: PendingIdentity
  existing?: Uint8Array
  failure?: { error: unknown }
  filled?: true
}
export type PendingPrograms = Map<Unit, Target>

export function sameIdentity(a: PendingIdentity, b: PendingIdentity) {
  return (
    a.ino === b.ino && a.version.file === b.version.file && a.version.content === b.version.content
  )
}

// A kernel request may be the only remaining reference to a program moved out
// of the image before a restart. The catalog authorizes content, never a path.
export function requestedProgram(
  image: Image,
  pending: PendingPrograms,
  jobs: ReadonlyMap<Unit, ReadonlySet<Target>>,
  file: PendingFile,
) {
  const matches = (unit: Unit) =>
    file.sha256 === unit.file.sha256 && file.size === BigInt(unit.file.bytes)
  function known(unit: Unit, target: Target) {
    const { identity } = target
    if (file.ino !== identity.ino && file.version.file !== identity.version.file) return
    if (!sameIdentity(file, identity) || !matches(unit)) throw new Error('Unknown pending program.')
    return { unit, target }
  }
  for (const [unit, target] of pending) {
    const request = known(unit, target)
    if (request) return request
  }
  for (const [unit, targets] of jobs) {
    for (const target of targets) {
      const request = known(unit, target)
      if (request) return request
    }
  }
  const unit = image.units.find(matches)
  if (!unit || BOOT_CRITICAL_FAMILIES.includes(unit.family))
    throw new Error('Unknown pending program.')
  return { unit, target: { identity: file } }
}

function hasUnhydratedPayload(unit: Unit, image: Image, record: Manifest): boolean {
  return unit.payloads.some((key) => {
    const expected = image.payloads[key]?.sha256
    return !expected || record.payloads?.[key] !== expected
  })
}

// A complete manifest can outlive a missing or replaced program. Return no inventory
// in that case so boot runs the same inspection and upgrade as for a partial manifest.
export async function pendingPrograms(
  root: RootedFilesystem,
  image: Image,
  record: Manifest,
  signal: AbortSignal,
  existingByUnit?: ReadonlyMap<string, Uint8Array>,
): Promise<PendingPrograms | undefined> {
  const programs: PendingPrograms = new Map()
  signal.throwIfAborted()
  const base = imagePath(record.generation)
  // Queue the boot inventory together and drain every stat before closing the root.
  const results = await Promise.allSettled(
    image.units.map((unit) => stat(root, base + unit.file.path)),
  )
  signal.throwIfAborted()
  let consistent = true
  for (const [index, result] of results.entries()) {
    if (result.status === 'rejected') throw result.reason
    const unit = image.units[index]!
    const entry = result.value
    const hardLinks = unit.links.filter((link) => link.kind === Link.Hard).length
    if (
      !entry ||
      !owned(entry, Kind.File, unit.file.mode) ||
      entry.size !== BigInt(unit.file.bytes) ||
      entry.nlink < BigInt(1 + hardLinks) ||
      (entry.pending && BOOT_CRITICAL_FAMILIES.includes(unit.family)) ||
      (!entry.pending && hasUnhydratedPayload(unit, image, record))
    ) {
      consistent = false
      continue
    }
    if (!entry.pending) continue
    const { ino, version } = entry
    programs.set(unit, {
      identity: { ino, version },
      existing: existingByUnit?.get(unit.name),
    })
  }
  return consistent ? programs : undefined
}

export async function fill(
  root: RootedFilesystem,
  identity: PendingIdentity,
  bytes: Uint8Array,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const stage = await root.stageFile()
  try {
    signal.throwIfAborted()
    await stage.write(bytes)
    signal.throwIfAborted()
    await stage.finish()
    signal.throwIfAborted()
    await root.fillPending(identity, stage, { durability: DURABLE })
  } catch (error) {
    await stage.abort()
    throw error
  }
}
