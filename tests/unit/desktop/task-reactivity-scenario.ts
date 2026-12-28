import { expect, spyOn, test } from 'bun:test'
import { observeTaskbar } from '../../../desktop-preview/taskbar-observer'
import { Workspaces } from '../../../src/desktop/actions'
import { activateTask, taskHint, taskKey } from '../../../src/desktop/tasks'
import { DEFAULT_VIEWPORT, ResizeEdge, WindowStateKey, WmCommandKind as Op } from '../../../src/wm'
import { addTerminal, addWayland, createViews } from '../wm/harness'

function taskbar() {
  const h = createViews()
  const { engine, views } = h
  const spaces = new Workspaces({ engine, views, setLayout() {} }, h.presentation.signal)
  const bar = observeTaskbar(spaces)
  return {
    h,
    spaces,
    task: bar.task,
    [Symbol.dispose]() {
      bar.dispose()
      h.presentation.abort()
      h.abort.abort()
    },
  }
}

test('resizing another output or a local edge keeps Main tasks and captures', () => {
  using bar = taskbar()
  const { spaces, h, task } = bar
  for (const id of ['A', 'B', 'C', 'D']) h.mount(addTerminal(id))
  const output = 'secondary'
  spaces.run({ kind: Op.AttachOutput, id: output, viewport: DEFAULT_VIEWPORT })
  const main = spaces.current()
  const original = task('A')!
  using capture = spyOn(spaces, 'capture')
  for (let frame = 1; frame <= 10; frame++) {
    const viewport = { ...DEFAULT_VIEWPORT, width: DEFAULT_VIEWPORT.width + frame }
    spaces.run({ kind: Op.SetViewport, output, viewport })
    expect(spaces.current()).toBe(main)
    expect(task('A')).toBe(original)
  }
  const width = () => spaces.currentFrame().windows.get('D')!.rect.width
  const before = width()
  spaces.run({ kind: Op.BeginResize, id: 'D', edge: ResizeEdge.Right })
  expect(task('D')).toBe(original)
  spaces.run({ kind: Op.PointerDelta, dx: 20, dy: 0 })
  expect(width()).toBe(before + 20)
  expect(task('D')).toBe(original)
  spaces.run({ kind: Op.EndInteraction })
  expect(task('D')).toBe(original)
  expect(capture).not.toHaveBeenCalled()
  expect(original.windows[0]!.target.current()).toBe(true)
})

test('the rendered task follows metadata, focus, workspace and minimization', () => {
  using bar = taskbar()
  const { spaces, h, task } = bar
  const id = 'guest'
  h.mount(addWayland(id, { width: 320, height: 240 }, { title: 'Before' }))
  const first = task(id)!
  spaces.run({ kind: Op.UpdateWindow, id, title: 'After' })
  expect(task(id)!.label).toBe('Wayland · After')
  expect(taskKey(task(id)!)).toBe(taskKey(first))
  h.mount(addTerminal('shell'))
  expect(task(id)!.windows[0]!.view.focused).toBe(false)
  spaces.focus(id)
  expect(task(id)!.windows[0]!.view.focused).toBe(true)
  spaces.run({ kind: Op.ToggleState, id, state: WindowStateKey.Minimized })
  expect(taskHint(spaces, task(id)!)).toBe('Desktop 1 · Minimized')
  spaces.add()
  spaces.move(id, spaces.current().activeWorkspaceId)
  expect(taskHint(spaces, task(id)!)).toBe('Desktop 2 · Minimized')
  spaces.run({ kind: Op.RemoveWindow, id })
  expect(task(id)).toBeUndefined()
})

test('a remap between frame deliveries revokes the old task even with identical metadata', () => {
  using bar = taskbar()
  const { spaces, h, task } = bar
  const id = 'guest'
  const add = addWayland(id, { width: 320, height: 240 })
  const node = h.mount(add).mount as unknown as HTMLElement
  const first = task(id)!
  h.onEffect = null
  h.engine.run([{ kind: Op.RemoveWindow, id }])
  h.views.unregisterMount(id, node)
  h.views.registerMount(id, node)
  spaces.run(add)
  const next = task(id)!
  expect(taskKey(next)).not.toBe(taskKey(first))
  expect(next.windows[0]!.target.current()).toBe(true)
  const retired = first.windows[0]!.target
  expect(retired.current()).toBe(false)
  activateTask(
    spaces,
    first,
    () => {
      throw new Error('unexpected launch')
    },
    false,
  )
  spaces.close(retired)
  expect(h.log.closes).toEqual([])
  expect(spaces.currentFrame().focusedId).toBe(id)
})
