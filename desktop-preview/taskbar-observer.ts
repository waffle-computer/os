import { createMemo, createRenderEffect, createRoot, flush } from 'solid-js'
import type { Workspaces } from '../src/desktop/actions'
import { tasks, type Task } from '../src/desktop/tasks'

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
