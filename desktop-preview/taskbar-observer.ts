import { createMemo, createRenderEffect, createRoot, flush } from 'solid-js'
import type { Workspaces } from '../src/desktop/actions'
import { tasks, type Task } from '../src/desktop/tasks'

/** Record each control computation, including reruns that produced an equal value. */
export function observeControl<T>(read: () => T) {
  flush()
  const samples: T[] = []
  const dispose = createRoot((release) => {
    createRenderEffect(read, (value) => {
      samples.push(value)
    })
    return release
  })
  return {
    samples() {
      flush()
      return samples
    },
    [Symbol.dispose]: dispose,
  }
}

/** Read the taskbar's last render without recomputing tasks when a test clicks. */
export function observeTaskbar(spaces: Workspaces) {
  let displayed: readonly Task[] = []
  const dispose = createRoot((release) => {
    const items = createMemo(() => tasks(spaces, () => false))
    createRenderEffect(items, (next) => {
      displayed = next
    })
    return release
  })
  function task(id: string) {
    flush()
    return displayed.find((item) => item.windows.some(({ view }) => view.id === id))
  }
  return { task, dispose }
}
