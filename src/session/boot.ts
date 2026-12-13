import type { Runtime } from '@waffle-os/runtime'
import { registerPrograms } from './programs'
import { mountPrograms, prepare, PROGRAM_TREES, storageInfo } from './storage'
import { Stage, type BootEvent } from './state'

export async function bootImage(
  runtime: Runtime,
  signal: AbortSignal,
  report?: (event: BootEvent) => void,
) {
  await prepare(runtime, signal)
  const storage = await storageInfo(globalThis.navigator?.storage)
  signal.throwIfAborted()
  report?.({ stage: Stage.Storage, storage })
  await mountPrograms(runtime, signal)
  report?.({ stage: Stage.Mounts, paths: PROGRAM_TREES })
  const image = await registerPrograms(runtime)
  signal.throwIfAborted()
  report?.({ stage: Stage.Programs, total: runtime.programs.status().length })
  return { image, storage }
}
