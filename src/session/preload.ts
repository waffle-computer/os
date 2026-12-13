import type { ProgramHandle } from '@waffle-os/runtime/programs'

export const LOADED = 'loaded'
const CONCURRENCY = 4
const PYTHON = 'python'
const first = [
  'ls',
  'cat',
  'echo',
  'touch',
  'mkdir',
  'rm',
  'cp',
  'mv',
  'clear',
  'grep',
  'rg',
  'sed',
  'find',
  'xargs',
  'jq',
  'diff',
  'tar',
]
const priority = new Map(first.map((name, index) => [name, index]))
priority.set(PYTHON, first.length + 1)
const rank = ({ name }: ProgramHandle) => priority.get(name) ?? first.length

export interface Progress {
  completed: number
  total: number
  current: string
  failed: number
  cached: number
}
export interface PreloadOptions {
  concurrency?: number
  onProgress?: (progress: Progress) => void
  signal?: AbortSignal
}

export async function preload(
  handles: readonly ProgramHandle[],
  lifetime: AbortSignal,
  { concurrency = CONCURRENCY, onProgress, signal }: PreloadOptions,
) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1)
    throw new RangeError('Concurrency must be a positive integer.')
  const stop = signal ? AbortSignal.any([lifetime, signal]) : lifetime
  const queue = handles.toSorted((a, b) => rank(a) - rank(b)).values()
  const total = handles.length
  let progress: Progress = { completed: 0, total, current: '', failed: 0, cached: 0 }
  const cancelled = Promise.withResolvers<void>()
  const cancel = () => cancelled.resolve()

  const active = new Set<string>()
  async function load(handle: ProgramHandle) {
    active.add(handle.name)
    progress = { ...progress, current: handle.name }
    onProgress?.(progress)
    if (stop.aborted) return
    const cached = handle.state.kind === LOADED
    let failed = false
    try {
      if (!cached) await handle.preload()
    } catch {
      failed = true
    }
    if (stop.aborted) return
    active.delete(handle.name)
    progress = {
      current: active.values().next().value ?? handle.name,
      total,
      completed: progress.completed + Number(!failed),
      failed: progress.failed + Number(failed),
      cached: progress.cached + Number(cached),
    }
    onProgress?.(progress)
  }

  async function worker() {
    while (!stop.aborted) {
      const next = queue.next()
      if (next.done) return
      await load(next.value)
    }
  }

  if (stop.aborted) return progress
  stop.addEventListener('abort', cancel, { once: true })
  try {
    const workers = Array.from({ length: Math.min(total, concurrency) }, worker)
    await Promise.race([Promise.all(workers), cancelled.promise])
    return progress
  } finally {
    stop.removeEventListener('abort', cancel)
  }
}
