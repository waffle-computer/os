import type { Runtime } from '@waffle-os/runtime'
import { preload, type PreloadOptions, type Progress } from './preload'
import { registerPrograms } from './programs'
import { mountPrograms, prepare, PROGRAM_TREES, storageInfo } from './storage'
import { Stage, type BootEvent } from './state'

export async function bootImage(
  runtime: Runtime,
  signal: AbortSignal,
  report?: (event: BootEvent) => void,
  options?: PreloadOptions,
) {
  await prepare(runtime, signal)
  const storage = await storageInfo(globalThis.navigator?.storage)
  signal.throwIfAborted()
  report?.({ stage: Stage.Storage, storage })
  await mountPrograms(runtime, signal)
  report?.({ stage: Stage.Mounts, paths: PROGRAM_TREES })
  const image = await registerPrograms(runtime)
  signal.throwIfAborted()
  const handles = runtime.programs.status()
  report?.({ stage: Stage.Programs, total: handles.length })
  if (!options) return { image, storage, skipped: false }
  const onProgress = (progress: Progress) => {
    report?.({ stage: Stage.Preload, progress })
    options.onProgress?.(progress)
  }
  const progress = await preload(handles, signal, { ...options, onProgress })
  return { image, storage, progress, skipped: Boolean(options.signal?.aborted) }
}
