import { describe, expect, mock, spyOn, test } from 'bun:test'
import { InterfaceName, XdgToplevelEvent, XdgToplevelRequest } from '../../../src/compositor'
import { Workspaces } from '../../../src/desktop/actions'
import { App, pinned, type AppName } from '../../../src/desktop/contracts'
import {
  activateTask,
  preserveWindowFocus,
  taskHint,
  taskKey,
  tasks,
} from '../../../src/desktop/tasks'
import { ShellReadiness } from '../../../src/session/shell-startup'
import { SessionStart } from '../../../src/ui/session-start'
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
import { joining } from '../fixture'
import { encode, View } from '../fixtures/terminal-view'
import { nextMacrotask } from '../ui/desktop-test-helpers'
import { FakeEvent, type FakeDocument, type FakeElement } from '../wm/fake-dom'
import { addTerminal, addWayland, createViews, MOBILE_VIEWPORT } from '../wm/harness'
import { desktop } from './live-harness'

const size = { width: 320, height: 240 }

async function followConsole(h: ReturnType<typeof desktop>) {
  const { presence, opened } = await joining(h.app)
  const view = new View()
  presence.view = view
  const open = SessionStart.prototype.open
  using startup = spyOn(SessionStart.prototype, 'open')
  startup.mockImplementation(function (this: SessionStart) {
    return open.call(this, async () => h.app.session)
  })
  await h.host.start()
  const grant = view.terminal('console')
  view.publish({ console: grant.id, extras: [] })
  view.grant(grant)
  presence.follow()
  await opened
  grant.push()
  await h.view.mounted
  await nextMacrotask()
  expect(h.context().terminals.shell).toBe(ShellReadiness.Ready)
  return grant
}

function clickButton(button: FakeElement) {
  if (button.dispatchEvent(new FakeEvent('mousedown'))) button.focus()
  button.dispatchEvent(new FakeEvent('click', { detail: 1 }))
}

/** Only the Solid elements are stand-ins. The host owns selection, the close button and typing. */
function settingsTask(h: ReturnType<typeof desktop>) {
  const { wm, spaces } = h.views[0]!
  const doc = h.context().main.ownerDocument as unknown as FakeDocument
  const workspace = doc.createElement('button')
  workspace.className = 'workspace'
  const current = spaces.current().activeWorkspaceId
  workspace.addEventListener('mousedown', preserveWindowFocus)
  workspace.addEventListener('click', () => spaces.select(current))
  const task = doc.createElement('button')
  task.className = 'task'
  h.context().main.append(workspace as unknown as HTMLElement, task as unknown as HTMLElement)
  const root = doc.createElement('div')
  root.className = 'desktop-client'
  const shortcuts = doc.createElement('button')
  shortcuts.textContent = 'Shortcuts'
  root.append(shortcuts)
  const mount = root as unknown as HTMLElement
  const id = 'settings'
  h.focus.mockImplementation(() => root.focus())
  h.close.mockImplementation((closing) => {
    wm.engine.afterRun(() => wm.removeWindow(closing, mount))
  })
  const settings = tasks(spaces, () => true).find((item) => item.app === App.Settings)!
  task.addEventListener('mousedown', preserveWindowFocus)
  task.addEventListener('click', () => {
    activateTask(
      spaces,
      settings,
      (appId) => {
        wm.views.registerMount(id, mount)
        spaces.run({ kind: Op.AddWindow, id, appId, windowKind: WindowKind.App, committed: size })
      },
      false,
    )
  })
  function close(key?: string) {
    const frame = doc.body.findFirst((element) => element.dataset.windowId === id)!
    const button = frame.findFirst(
      (element) => element.attributes.get('aria-label') === 'Close window',
    )!
    if (key) {
      button.focus()
      button.dispatchEvent(new FakeEvent('focusin'))
      const stroke = { code: key, key: key === 'Space' ? ' ' : key }
      expect(button.dispatchEvent(new FakeEvent('keydown', stroke))).toBe(true)
      if (key === 'Space') expect(button.dispatchEvent(new FakeEvent('keyup', stroke))).toBe(true)
    }
    button.click()
    expect(wm.engine.get(id)).toBeUndefined()
    expect(frame.inert && frame.isConnected).toBe(true)
    return frame
  }
  return { doc, workspace, task, root, shortcuts, close }
}

test.each(['window', 'Shortcuts', 'workspace', 'Enter', 'Space'])(
  'closing Settings returns typing to the follower (%s)',
  async (target) => {
    const h = desktop()
    try {
      const grant = await followConsole(h)
      const { doc, workspace, task, root, shortcuts, close } = settingsTask(h)
      const field = doc.activeElement!
      expect(field.tagName).toBe('TEXTAREA')
      const type = (text: string) => {
        expect(doc.activeElement === field).toBe(true)
        field.value = text
        expect(field.dispatchEvent(new FakeEvent('input'))).toBe(true)
      }
      type('a')
      if (target === 'workspace') clickButton(workspace)
      clickButton(task)
      expect(doc.activeElement?.className).toBe(root.className)
      expect(h.views[0]!.services.progress?.()).toBe('')
      if (target === 'Shortcuts') shortcuts.focus()
      field.value = 'inactive'
      expect(field.dispatchEvent(new FakeEvent('input'))).toBe(false)
      const exiting = close(target === 'Enter' || target === 'Space' ? target : undefined)
      expect(h.context().wm.engine.focusedId).toBe('terminal-1')
      type('x')
      exiting.animations.at(-1)!.finish()
      expect(exiting.isConnected).toBe(false)
      type('y')
      await nextMacrotask()
      expect(grant.writes).toEqual([encode('a'), encode('x'), encode('y')])
    } finally {
      await h.shutdown()
    }
  },
)

test('a keyboard user on the Settings task keeps focus when the window closes', async () => {
  const h = desktop()
  try {
    const grant = await followConsole(h)
    const { doc, task, close } = settingsTask(h)
    task.focus()
    grant.push(encode('passive output'))
    await nextMacrotask()
    expect(doc.activeElement === task).toBe(true)
    task.click()
    expect(doc.activeElement === task).toBe(true)
    close()
    expect(h.context().wm.engine.focusedId).toBe('terminal-1')
    expect(doc.activeElement === task).toBe(true)
    expect(grant.writes).toBeEmpty()
  } finally {
    await h.shutdown()
  }
})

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
    expect(await clientGets(p, () => click(WINDOW_ID, true))).toEqual([
      'keys enter ' + Id.Parent,
      'modifiers 0',
    ])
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
