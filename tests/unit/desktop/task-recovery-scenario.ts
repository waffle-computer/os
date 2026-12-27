import { expect, test } from 'bun:test'
import { createMemo, createRenderEffect, createRoot, flush } from 'solid-js'
import type { CompositorHost } from '../../../src/compositor/host'
import { Workspaces } from '../../../src/desktop/actions'
import { activateTask, tasks, type Task } from '../../../src/desktop/tasks'
import type { View } from '../../../src/terminal/terminal'
import { DesktopOutputs } from '../../../src/ui/shell/outputs'
import { TerminalTransfers, type TerminalClient } from '../../../src/ui/terminal-transfer'
import { WaylandTransfers } from '../../../src/ui/wayland-transfer'
import { MAIN_OUTPUT, WindowKind, WmCommandKind, type WindowKindValue } from '../../../src/wm'
import { defaultWindowParts } from '../../../src/wm/defaults'
import {
  createSecondaryDesktop,
  nextMacrotask,
  stubDesktopWindowApis,
} from '../ui/desktop-test-helpers'
import { addTerminal, addWayland, createViews, fakeFooter } from '../wm/harness'

const id = 'returning'

function unexpectedLaunch(): never {
  throw new Error('Unexpected launch')
}

/** Observe exactly what the mounted taskbar last rendered, without polling tasks() on click. */
function taskbar(spaces: Workspaces) {
  let displayed: readonly Task[] = []
  const dispose = createRoot((release) => {
    const items = createMemo(() => tasks(spaces, () => false))
    createRenderEffect(items, (next) => {
      displayed = next
    })
    return release
  })
  function task() {
    flush()
    return displayed.find((item) => item.windows.some(({ view }) => view.id === id))!
  }
  return { task, dispose }
}

function recovery(kind: WindowKindValue) {
  const h = createViews()
  stubDesktopWindowApis(h.doc)
  const { engine, views, abort } = h
  const outputs = new DesktopOutputs(h.root as unknown as HTMLElement, abort.signal)
  const wm = { engine, views, outputs }
  const secondary = createSecondaryDesktop(h.doc)
  const { output } = outputs.attach(secondary.child, engine, views, {
    ...defaultWindowParts,
    footer: fakeFooter(h),
  })
  const mount = secondary.doc.createElement('div') as unknown as HTMLElement
  const held = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const wait = () => {
    held.resolve()
    return release.promise
  }
  if (kind === WindowKind.Terminal) {
    const view = {
      moveTo: wait,
      async prepare() {},
      retireRoute() {},
      covered() {},
      reveal() {},
      focus() {},
      show() {},
      release() {},
    } as unknown as View
    const term: TerminalClient = { id, mount, view, field: undefined }
    new TerminalTransfers(wm, new Map([[id, term]]), () => true)
  } else {
    const compositor = {
      retireDocument() {},
      restoreWindowSeat() {},
      restoreWindowDomFocus() {},
      async moveWindowToDocument(_id: string, doc: Document) {
        await wait()
        doc.adoptNode(mount)
        return true
      },
    } as unknown as CompositorHost
    new WaylandTransfers(wm, () => compositor)
  }
  const spaces = new Workspaces(
    {
      engine,
      views,
      setLayout: (layout) =>
        engine.run([{ kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout }]),
    },
    abort.signal,
  )
  const bar = taskbar(spaces)
  views.registerMount(id, mount)
  const to = { output: output.id }
  const add =
    kind === WindowKind.Terminal
      ? addTerminal(id, to)
      : addWayland(id, { width: 320, height: 210 }, to)
  spaces.run(add)
  return { h, spaces, bar, secondary, held, release }
}

for (const kind of [WindowKind.Terminal, WindowKind.Wayland]) {
  test('task after delayed recovery of ' + kind, async () => {
    const { h, spaces, bar, secondary, held, release } = recovery(kind)
    try {
      expect(bar.task()).toBeUndefined()
      secondary.close()
      await held.promise
      const frame = spaces.currentFrame()
      expect(frame.focusedId).toBe(id)
      const old = bar.task().windows[0]!.target
      if (kind === WindowKind.Terminal)
        expect(h.views.mountOf(id)?.className).toBe('wos-terminal-recovery')
      else expect(h.views.mountOf(id)).toBeUndefined()
      release.resolve()
      await nextMacrotask()
      expect(spaces.currentFrame()).toBe(frame)
      const task = bar.task()
      expect(old.current()).toBe(false)
      expect(task.windows[0]!.target.current()).toBe(true)
      spaces.close(old)
      expect(h.log.closes).toHaveLength(0)
      activateTask(spaces, task, unexpectedLaunch, false)
      expect(spaces.currentFrame().windows.get(id)?.minimized).toBe(true)
      activateTask(spaces, bar.task(), unexpectedLaunch, false)
      expect(spaces.currentFrame().focusedId).toBe(id)
    } finally {
      release.resolve()
      bar.dispose()
      h.abort.abort()
    }
  })
}
