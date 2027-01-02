import { DesktopCommands } from '../../../src/commands/desktop'
import { expect, mock, spyOn, test } from 'bun:test'
import { observeControl, observeTaskbar } from '../../../desktop-preview/taskbar-observer'
import { Panel, type DesktopHost, type Windows } from '../../../src/desktop/contracts'
import { Settings } from '../../../src/desktop/preferences'
import { installPageGlobals } from '../fixtures/page-globals'
import { Workspaces } from '../../../src/desktop/actions'
import { activateTask, taskHint, taskKey } from '../../../src/desktop/tasks'
import {
  DEFAULT_VIEWPORT,
  DismissReason,
  ResizeEdge,
  WindowStateKey,
  WmCommandKind as Op,
} from '../../../src/wm'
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

test('full screen observes the local front window and its registration independently', () => {
  using bar = taskbar()
  const { spaces, h } = bar
  const id = 'shell'
  const mount = h.mount(addTerminal(id)).mount as unknown as HTMLElement
  const output = 'side'
  spaces.run({ kind: Op.AttachOutput, id: output, viewport: DEFAULT_VIEWPORT })
  using target = observeControl(() => spaces.fullScreenTarget())
  expect(target.samples()).toEqual([undefined])
  const local = spaces.current()
  spaces.run({ kind: Op.ToggleState, id, state: WindowStateKey.Fullscreen })
  const first = target.samples().at(-1)!
  expect(first.id).toBe(id)
  expect(spaces.current()).toBe(local)
  const viewport = { ...DEFAULT_VIEWPORT, width: DEFAULT_VIEWPORT.width + 20 }
  spaces.run({ kind: Op.SetViewport, output, viewport })
  expect(target.samples()).toHaveLength(2)
  const frame = spaces.currentFrame()
  h.views.unregisterMount(id, mount)
  h.views.registerMount(id, mount)
  expect(h.views.refreshMount(id, mount)).toBe(true)
  const replacement = target.samples().at(-1)!
  expect(spaces.currentFrame()).toBe(frame)
  expect(first.current()).toBe(false)
  expect(replacement.current()).toBe(true)
  spaces.run({ kind: Op.ToggleState, id, state: WindowStateKey.Fullscreen })
  expect(target.samples().at(-1)).toBeUndefined()
})

// Only the visual clients need JSX compilation. Exercise the real shell in this isolated process.
await mock.module('../../../src/desktop/clients', () => ({
  Clients: class {
    dispose() {}
  },
}))
await mock.module('../../../src/desktop/settings', () => ({ SettingsPage: {} }))
const { Desktop } = await import('../../../src/desktop/shell')

test('panel reads skip geometry and follow ownership when the same layer ID reopens', () => {
  const h = createViews()
  const { engine, views, doc } = h
  installPageGlobals({ window: doc.defaultView })
  const settings = new Settings({ storage: null })
  try {
    const wm: Windows = {
      engine,
      views,
      keys: views.keys(doc as unknown as Document)!,
      isOpen: (id) => engine.layers.some((layer) => layer.id === id),
      openLayer: (layer) => engine.run([{ kind: Op.OpenLayer, layer }]),
      closeLayer: (id) => engine.run([{ kind: Op.DismissLayer, id, reason: DismissReason.Owner }]),
      setLayout() {},
      removeWindow() {},
      toggleOverview: () => false,
    }
    const root = h.root as unknown as HTMLElement
    Object.assign(root.style, { getPropertyPriority: () => '' })
    const layer = doc.createElement('div') as unknown as HTMLElement
    const commands = new DesktopCommands(wm, h.presentation.signal, () => undefined)
    const desktop = new Desktop(
      root,
      root,
      layer,
      wm,
      { settings, commands, dispatch: commands.user(h.presentation.signal) } as DesktopHost,
      h.presentation.signal,
    )
    const { spaces } = desktop
    using context = observeControl(() => desktop.context)
    expect(context.samples()).toHaveLength(1)
    const output = 'side'
    spaces.run({ kind: Op.AttachOutput, id: output, viewport: DEFAULT_VIEWPORT })
    const viewport = { ...DEFAULT_VIEWPORT, width: DEFAULT_VIEWPORT.width + 20 }
    spaces.run({ kind: Op.SetViewport, output, viewport })
    expect(context.samples()).toHaveLength(1)
    const first = { label: 'First', point: { x: 0, y: 0 }, choices: [] }
    const next = { ...first, label: 'Next' }
    desktop.show(Panel.Context, first)
    expect(context.samples().at(-1)).toBe(first)
    desktop.show(Panel.Context, next)
    expect(context.samples().at(-1)).toBe(next)
    const foreign = { ...engine.layers.at(-1)! }
    spaces.run(
      { kind: Op.DismissLayer, id: foreign.id, reason: DismissReason.Owner },
      { kind: Op.OpenLayer, layer: foreign },
    )
    expect(context.samples().at(-1)).toBeUndefined()
  } finally {
    h.presentation.abort()
    h.abort.abort()
    settings.dispose()
  }
})
