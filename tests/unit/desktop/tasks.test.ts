import { describe, expect, mock, test } from 'bun:test'
import { InterfaceName, XdgToplevelEvent, XdgToplevelRequest } from '../../../src/compositor'
import { Workspaces } from '../../../src/desktop/actions'
import { App, pinned, type AppName } from '../../../src/desktop/contracts'
import { activateTask, taskHint, taskKey, tasks } from '../../../src/desktop/tasks'
import {
  DEFAULT_VIEWPORT,
  LayoutMode,
  MAIN_OUTPUT,
  OVERVIEW_LAYER,
  WindowKind,
  WmCommandKind as Op,
  type WmEngine,
  type WmViews,
} from '../../../src/wm'
import { encodeWaylandReq } from '../../wayland-helpers'
import { WINDOW_ID } from '../compositor/host-harness'
import { clientGets } from '../compositor/input-events'
import { installPage, layer } from '../compositor/page-harness'
import { eventsOf } from '../compositor/popup-client'
import {
  ackConfigure,
  draw,
  getKeyboard,
  Id,
  openPopup,
  SMALL,
  unmap,
  WIDE,
} from '../compositor/worker-client'
import { addTerminal, addWayland, createViews, MOBILE_VIEWPORT } from '../wm/harness'

const size = { width: 320, height: 240 }

function controls(engine: WmEngine, views: WmViews, signal: AbortSignal) {
  const spaces = new Workspaces(
    {
      engine,
      views,
      setLayout: (layout) => engine.run([{ kind: Op.SetLayout, output: MAIN_OUTPUT, layout }]),
    },
    signal,
  )
  spaces.initialize(LayoutMode.Floating)
  const items = () => tasks(spaces, (app) => app !== App.Editor)
  const find = (key: string) =>
    items().find((item) => (item.app ?? item.windows[0]?.target.id) === key)!
  const launch = mock((_app: AppName, _additional: boolean) => {})
  const click = (key: string, shift = false) => activateTask(spaces, find(key), launch, shift)
  return { spaces, items, find, launch, click }
}

function metadata(title: string, appId: string) {
  const request = (opcode: number, text: string) =>
    encodeWaylandReq(Id.ParentRole, InterfaceName.XdgToplevel, opcode, [text])
  return [request(XdgToplevelRequest.SetTitle, title), request(XdgToplevelRequest.SetAppId, appId)]
}

describe('the mapped Wayland task', () => {
  const page = installPage({
    hasDesktop: true,
    onFocusChanged: (id) => page().host.host.handleWindowFocusChanged(id, true),
  })

  function bar() {
    const { engine, desktop } = page().host
    return controls(engine, desktop!.views, desktop!.firstPresentation.signal)
  }

  test('follows the client through map, retitle, minimize, keyboard focus, close and unmap', async () => {
    const p = page()
    const { engine, desktop } = p.host
    const { spaces, items, find, click, launch } = bar()
    desktop!.openTerminal('shell')
    await p.send(getKeyboard, metadata(App.Terminal, App.Terminal))
    expect(items().map((task) => task.label)).toEqual([App.Terminal, App.Files, App.Settings])
    await p.send(draw(Id.Parent, Id.WideBuffer))
    await p.shows({ [Id.Parent]: [layer(Id.Parent, WIDE)] })
    const first = find(WINDOW_ID)
    expect(first.app).toBeUndefined()
    expect(first.label).toBe('Wayland · Terminal')
    expect(first.windows[0]!.view.focused).toBe(true)
    expect(find(App.Terminal).windows.map(({ view }) => view.id)).toEqual(['shell'])
    expect(taskHint(spaces, first)).toBe('Desktop 1')

    const title = '<img src=x onerror=alert(1)>'
    await p.send(metadata(title, App.Files))
    desktop!.draw()
    expect(find(WINDOW_ID).label).toBe('Wayland · ' + title)
    expect(taskKey(find(WINDOW_ID))).toBe(taskKey(first))
    expect(find(App.Files).windows).toHaveLength(0)
    expect(await clientGets(p, () => click(WINDOW_ID))).toEqual(['keys leave ' + Id.Parent])
    expect(engine.focusedId).toBe('shell')
    expect(taskHint(spaces, find(WINDOW_ID))).toBe('Desktop 1 · Minimized')
    const second = spaces.current().workspaces[1]!.id
    spaces.move(WINDOW_ID, second)
    expect(taskHint(spaces, find(WINDOW_ID))).toBe('Desktop 2 · Minimized')
    expect(await clientGets(p, () => click(WINDOW_ID, true))).toEqual(['keys enter ' + Id.Parent])
    expect(spaces.current().activeWorkspaceId).toBe(second)
    expect(find(WINDOW_ID).windows[0]!.view).toMatchObject({ visible: true, minimized: false })
    click(App.Terminal)
    expect(engine.focusedId).toBe('shell')
    expect(launch).not.toHaveBeenCalled()
    const task = find(WINDOW_ID).windows[0]!
    spaces.focus(task.target)
    expect(engine.focusedId).toBe(WINDOW_ID)
    click(App.Terminal)
    spaces.close(task.target)
    p.step()
    await p.send()
    expect(engine.focusedId).toBe('shell')
    expect(eventsOf(p, Id.ParentRole, XdgToplevelEvent.Close)).toHaveLength(1)
    expect(find(WINDOW_ID)).toBeDefined()
    await p.send(unmap(Id.Parent))
    desktop!.draw()
    expect(find(WINDOW_ID)).toBeUndefined()
    expect(task.target.current()).toBe(false)
    expect(p.host.errors).toEqual([])
  })

  test('popups stay with their parent and never add another task', async () => {
    const p = page()
    const { items } = bar()
    await p.send(draw(Id.Parent, Id.WideBuffer), openPopup)
    await ackConfigure(p.gate, Id.ChildXdg)
    await p.send(draw(Id.Child, Id.SmallBuffer))
    await p.shows({ [Id.Parent]: [layer(Id.Parent, WIDE)], [Id.Child]: [layer(Id.Child, SMALL)] })
    expect(items().filter((item) => !item.app)).toHaveLength(1)
  })
})

test('pins group only trusted windows and same-name guests switch independently', () => {
  const h = createViews()
  const { spaces, items, find, click, launch } = controls(h.engine, h.views, h.abort.signal)
  try {
    h.mount(addTerminal('first'))
    h.mount(addTerminal('second'))
    h.mount({ kind: Op.AddWindow, id: 'folder', windowKind: WindowKind.App, appId: App.Files })
    for (const appId of pinned) h.mount(addWayland('wl-' + appId, size, { appId, title: 'Copy' }))
    h.mount(addWayland('other', size, { appId: App.Files, title: 'Copy' }))
    const guests = items().filter((task) => !task.app)
    expect(guests).toHaveLength(pinned.length + 1)
    expect(new Set(guests.map(taskKey)).size).toBe(guests.length)
    expect(new Set(guests.map((task) => task.label)).size).toBe(guests.length)
    expect(find(App.Files).windows.map(({ view }) => view.id)).toEqual(['folder'])
    expect(find(App.Editor)).toBeUndefined()
    expect(taskHint(spaces, find(App.Terminal))).toBe('2 windows')
    click('wl-Files')
    expect(h.engine.focusedId).toBe('wl-Files')
    click('other')
    expect(h.engine.focusedId).toBe('other')
    click(App.Terminal)
    expect(h.engine.focusedId).toBe('first')
    click(App.Terminal)
    expect(h.engine.focusedId).toBe('second')
    click(App.Terminal, true)
    click(App.Settings)
    expect(launch.mock.calls).toEqual([
      [App.Terminal, true],
      [App.Settings, false],
    ])
  } finally {
    h.abort.abort()
  }
})

test('a guest on another output leaves this taskbar and cannot be closed from an old menu', () => {
  const h = createViews()
  const { spaces, find, items } = controls(h.engine, h.views, h.abort.signal)
  try {
    const output = 'secondary'
    const windowId = 'guest'
    h.mount(addWayland(windowId, size, { appId: 'example', title: '  ' }))
    const local = find(windowId)
    expect(local.label).toBe('Wayland · example')
    spaces.run(
      { kind: Op.AttachOutput, id: output, viewport: DEFAULT_VIEWPORT },
      { kind: Op.MoveToOutput, windowId, output },
    )
    expect(find(windowId)).toBeUndefined()
    spaces.close(local.windows[0]!.target)
    expect(h.log.closes).toEqual([])
    spaces.run({ kind: Op.DetachOutput, id: output })
    expect(items().filter((item) => !item.app)).toHaveLength(1)
    expect(find(windowId).windows[0]!.target.current()).toBe(true)
  } finally {
    h.abort.abort()
  }
})

test('a task and its menu cannot follow a remap of the same id and element or a retired view', () => {
  const h = createViews()
  const { spaces, find, launch } = controls(h.engine, h.views, h.presentation.signal)
  try {
    h.mount(addTerminal('shell'))
    const add = addWayland('reused', size)
    const { mount } = h.mount(add)
    const old = find(add.id)
    const target = old.windows[0]!.target
    h.onEffect = null
    h.engine.run([{ kind: Op.RemoveWindow, id: add.id }])
    const node = mount as unknown as HTMLElement
    h.views.unregisterMount(add.id, node)
    h.views.registerMount(add.id, node)
    h.engine.run([add])
    h.engine.frame.flush()
    const replacement = find(add.id)
    expect(taskKey(replacement)).not.toBe(taskKey(old))
    expect(replacement.windows[0]!.target.current()).toBe(true)
    activateTask(spaces, old, launch, false)
    expect(h.engine.focusedId).toBe(add.id)
    spaces.focus('shell')
    spaces.focus(target)
    spaces.close(target)
    expect(h.engine.focusedId).toBe('shell')
    h.presentation.abort()
    activateTask(spaces, replacement, launch, false)
    spaces.close(replacement.windows[0]!.target)
    expect(h.engine.focusedId).toBe('shell')
    expect(h.log.closes).toEqual([])
    expect(launch).not.toHaveBeenCalled()
  } finally {
    h.abort.abort()
  }
})

test('a phone task leaves the card picker and keeps the active client visible on another tap', () => {
  const h = createViews({ viewport: MOBILE_VIEWPORT })
  const { click, spaces } = controls(h.engine, h.views, h.abort.signal)
  try {
    h.mount(addWayland('guest', size))
    h.mount(addTerminal('shell'))
    expect(h.views.toggleOverview()).toBe(true)
    expect(h.engine.layers).toContain(OVERVIEW_LAYER)
    click('guest')
    expect(h.engine.layers).toEqual([])
    expect(h.engine.focusedId).toBe('guest')
    click('guest')
    expect(h.engine.focusedId).toBe('guest')
    expect(spaces.frame().windows.get('guest')).toMatchObject({ visible: true, minimized: false })
  } finally {
    h.abort.abort()
  }
})
