import { expect, test } from 'bun:test'
import { Catalogue } from '../../src/commands/catalogue'
import { Application, Source, type Caller } from '../../src/commands/contract'
import { Focus, List, Place } from '../../src/commands/window-actions'
import { registerWindows } from '../../src/commands/windows'
import {
  DEFAULT_VIEWPORT,
  DestinationKind,
  Direction,
  LayoutMode,
  MAIN_OUTPUT,
  OVERVIEW_LAYER,
  Region,
  WindowKind,
  WindowStateKey,
  WmCommandKind as Op,
} from '../../src/wm'
import { defaultWindowParts } from '../../src/wm/defaults'
import { FakeDocument } from './wm/fake-dom'
import {
  addTerminal,
  addWayland,
  createViews,
  fakeFooter,
  MOBILE_VIEWPORT,
  rectOf,
} from './wm/harness'

const apps = [Application.Terminal, Application.Settings, Application.Files]
const left = { kind: DestinationKind.Region, region: Region.LeftHalf } as const
const size = { width: 300, height: 200 }

function desktop() {
  const h = createViews()
  const { signal } = h.abort
  const catalogue = new Catalogue(
    (id) => windowId(id),
    () => {},
  )
  const windowId: (id: string) => string | undefined = registerWindows(
    catalogue,
    h,
    () => apps,
    signal,
  )
  const bind = (options: Partial<Caller> = {}) =>
    catalogue.bind({ source: Source.Guest, current: () => true, signal, ...options })
  const guest = bind({ terminal: 'shell' })
  h.mount(addTerminal('shell', { title: 'Terminal 1' }))
  return { h, bind, guest, windowId }
}

test('a background caller places its own terminal. Values match the applied frames', async () => {
  const { h, guest, bind } = desktop()
  h.mount(addTerminal('other', { title: 'Terminal 2' }))
  const before = rectOf(h, 'shell')
  const result = await guest(Place, { to: left })
  const after = rectOf(h, 'shell')
  expect(after).toEqual({ x: 0, y: 0, width: 640, height: 720 })
  expect(result).toEqual({ ok: true, target: 'w1', changed: true, before, after })
  expect(h.engine.focusedId).toBe('other')
  expect(await guest(Place, { target: 'w1', to: left })).toEqual({
    ok: true,
    target: 'w1',
    changed: false,
    before: after,
    after,
  })
  const missing = await bind()(Place, { to: left })
  expect(missing).toMatchObject({ ok: false, error: expect.stringContaining('Specify a window') })
  expect(await guest(Focus, {})).toEqual({
    ok: true,
    target: 'w1',
    changed: true,
    before: 'w2',
    after: 'w1',
  })
  expect(await guest(Focus, {})).toMatchObject({ ok: true, changed: false })
  h.abort.abort()
})

test('list and ambiguous names include inactive desktops and the IDs needed to focus them', async () => {
  const { h, guest } = desktop()
  h.engine.run([{ kind: Op.CreateWorkspace, output: MAIN_OUTPUT, workspaceId: 'next' }])
  h.mount(addTerminal('other', { title: 'Terminal 2' }))
  expect(await guest(List, {})).toMatchObject({
    ok: true,
    apps,
    outputs: [{ id: 'o1', layout: LayoutMode.Floating }],
    desktops: [
      { id: 'd1', output: 'o1', active: false },
      { id: 'd2', output: 'o1', active: true },
    ],
    windows: [
      { id: 'w1', title: 'Terminal 1', desktop: 'd1', focused: false, hidden: true },
      { id: 'w2', title: 'Terminal 2', desktop: 'd2', focused: true, hidden: false },
    ],
  })
  const ambiguous = await guest(Focus, { target: 'terminal' })
  expect(ambiguous).toMatchObject({
    ok: false,
    error: expect.stringMatching(/w1 Terminal 1 .*d1.*w2 Terminal 2 .*d2/),
  })
  expect(await guest(Place, { to: left })).toMatchObject({
    ok: false,
    error: expect.stringContaining('waffle window focus w1'),
  })
  expect(h.engine.focusedId).toBe('other')
  expect(await guest(Focus, { target: 'w1' })).toMatchObject({ ok: true, after: 'w1' })
  h.engine.run([{ kind: Op.ToggleState, id: 'shell', state: WindowStateKey.Minimized }])
  expect(await guest(Place, { to: left })).toMatchObject({
    ok: false,
    error: expect.stringContaining('waffle window focus w1'),
  })
  expect(await guest(Focus, {})).toMatchObject({ ok: true, after: 'w1' })
  expect(h.engine.frame.get().windows.get('shell')?.minimized).toBe(false)
  h.abort.abort()
})

test('an ID cannot address a fresh mapping, a raw internal name or a Wayland impostor', async () => {
  const { h, guest, windowId } = desktop()
  const { engine, views } = h
  const command = addWayland('client', size, { appId: Application.Files })
  const { mount } = h.mount(command)
  expect(windowId('client')).toBe('w2')
  expect(await guest(Focus, { target: 'Files' })).toMatchObject({ ok: false })
  expect(await guest(Focus, { target: 'client' })).toMatchObject({ ok: false })
  engine.run([{ kind: Op.RemoveWindow, id: 'client' }])
  views.unregisterMount('client', mount as unknown as HTMLElement)
  h.mount({ ...command, appId: 'w2' })
  expect(windowId('client')).toBe('w3')
  expect(await guest(Focus, { target: 'w2' })).toMatchObject({ ok: false })
  h.mount({ kind: Op.AddWindow, windowKind: WindowKind.App, id: 'files', appId: Application.Files })
  expect(await guest(Focus, { target: 'FILES' })).toMatchObject({ ok: true, target: 'w4' })
  h.abort.abort()
  expect(windowId('client')).toBeUndefined()
  expect(await guest(List, {})).toMatchObject({ ok: false })
})

test('a desktop keeps its public ID when reordered and loses it when removed', async () => {
  const { h, guest } = desktop()
  const second = { workspaceId: 'other', output: MAIN_OUTPUT }
  const create = { kind: Op.CreateWorkspace, ...second } as const
  h.engine.run([create])
  expect(await guest(List, {})).toMatchObject({ desktops: [{ id: 'd1' }, { id: 'd2' }] })
  h.engine.run([{ kind: Op.ReorderWorkspace, ...second, index: 0 }])
  expect(await guest(List, {})).toMatchObject({ desktops: [{ id: 'd2' }, { id: 'd1' }] })
  h.engine.run([{ kind: Op.RemoveWorkspace, ...second }])
  h.engine.frame.flush()
  h.engine.run([create])
  expect(await guest(List, {})).toMatchObject({ desktops: [{ id: 'd1' }, { id: 'd3' }] })
  h.abort.abort()
})

test('a replaced mount cannot receive a result for its predecessor', async () => {
  const { h, guest } = desktop()
  h.mount(addTerminal('other'))
  const remount = () => {
    const mount = h.views.mountOf('shell')!
    h.views.unregisterMount('shell', mount)
    h.views.registerMount('shell', mount)
  }
  h.onEffect = (event) => {
    if (event === 'focusChanged' || event === 'arranged') remount()
  }
  expect(await guest(Focus, { target: 'w1' })).toMatchObject({ ok: false })
  expect(h.engine.focusedId).toBe('shell')
  expect(await guest(Place, { target: 'w1', to: left })).toMatchObject({ ok: false })
  expect(h.log.reports).toHaveLength(1)
  h.abort.abort()
})

test('direct UI focus closes the phone overview and selects the window on its own desktop', () => {
  const { h, bind } = desktop()
  const output = MAIN_OUTPUT
  h.engine.run([
    { kind: Op.SetViewport, output, viewport: MOBILE_VIEWPORT },
    { kind: Op.CreateWorkspace, output, workspaceId: 'other' },
  ])
  h.mount(addTerminal('other'))
  h.engine.run([{ kind: Op.OpenLayer, layer: OVERVIEW_LAYER }])
  expect(h.engine.focusedId).toBeNull()
  const user = bind({ source: Source.User, output })
  expect(user(Focus, { target: 'shell' })).toMatchObject({ ok: true, before: null, after: 'w1' })
  expect(h.engine.focusedId).toBe('shell')
  expect(h.engine.layers).toBeEmpty()
  h.abort.abort()
})

test('list reads the latest layout of each output independently of its desktop IDs', async () => {
  const { h, guest } = desktop()
  const output = 'second'
  h.engine.run([{ kind: Op.AttachOutput, id: output, viewport: DEFAULT_VIEWPORT }])
  const first = await guest(List, {})
  if (!first.ok) throw new Error(first.error)
  h.engine.run([{ kind: Op.SetLayout, output, layout: LayoutMode.Tiling }])
  expect(await guest(List, {})).toMatchObject({
    outputs: [
      { id: 'o1', layout: LayoutMode.Floating },
      { id: 'o2', layout: LayoutMode.Tiling },
    ],
    desktops: first.desktops,
  })
  h.engine.run([{ kind: Op.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Scrolling }])
  expect(await guest(List, {})).toMatchObject({
    outputs: [
      { id: 'o1', layout: LayoutMode.Scrolling },
      { id: 'o2', layout: LayoutMode.Tiling },
    ],
    desktops: first.desktops,
  })
  h.abort.abort()
})

test('a transferred window keeps its ID and the two default workspaces have distinct IDs', async () => {
  const { h, guest, windowId, bind } = desktop()
  const { engine, views, abort } = h
  const id = 'second'
  const doc = new FakeDocument()
  const root = doc.createElement('div')
  doc.body.append(root)
  engine.run([{ kind: Op.AttachOutput, id, viewport: DEFAULT_VIEWPORT }])
  const output = views.attachOutput(id, root as unknown as HTMLElement, abort.signal)
  output.present({ ...defaultWindowParts, pageKeys: true, footer: fakeFooter(h) }, abort.signal)
  const original = views.mountOf('shell')!
  views.unregisterMount('shell', original)
  expect(await guest(Focus, { target: 'w1' })).toMatchObject({ ok: false })
  engine.run([{ kind: Op.MoveToOutput, windowId: 'shell', output: id }])
  const next = doc.createElement('div') as unknown as HTMLElement
  views.registerMount('shell', next)
  expect(views.refreshMount('shell', next)).toBe(true)
  expect(windowId('shell')).toBe('w1')
  expect(await guest(List, {})).toMatchObject({
    outputs: [
      { id: 'o1', layout: LayoutMode.Floating },
      { id: 'o2', layout: LayoutMode.Floating },
    ],
    desktops: [
      { id: 'd1', output: 'o1' },
      { id: 'd2', output: 'o2' },
    ],
    windows: [{ id: 'w1', output: 'o2', desktop: 'd2' }],
  })
  const stale = bind({ source: Source.User, output: MAIN_OUTPUT })
  expect(await stale(Focus, { target: 'shell' })).toMatchObject({ ok: false })
  expect(await guest(Place, { to: left })).toMatchObject({ ok: true, target: 'w1' })
  abort.abort()
})

test('the window planner decides layout refusals and beside placements', async () => {
  const { h, guest } = desktop()
  const to = { kind: DestinationKind.Beside, side: Direction.Right, windowId: 'w2' } as const
  h.mount(addTerminal('other', { title: 'Terminal 2' }))
  expect(await guest(Place, { to })).toMatchObject({
    ok: false,
    error: expect.stringContaining('Floating'),
  })
  h.engine.run([{ kind: Op.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Scrolling }])
  expect(await guest(Place, { to })).toMatchObject({ ok: true, changed: true, target: 'w1' })
  expect(h.engine.windowIds).toEqual(['other', 'shell'])
  expect(await guest(Place, { to })).toMatchObject({ ok: true, changed: false })
  h.abort.abort()
})

test('only live user gestures can submit a batch, even while the engine is delivering effects', () => {
  const { h, guest, bind } = desktop()
  h.mount(addTerminal('other'))
  const batch = [{ kind: Op.Focus, id: 'shell' }] as const
  expect(guest(Focus, { batch })).toMatchObject({ ok: false })
  const retired = bind({ source: Source.User, current: () => false })
  expect(retired(Focus, { batch })).toMatchObject({ ok: false })
  expect(h.engine.focusedId).toBe('other')
  const user = bind({ source: Source.User })
  h.onEffect = (name) => {
    if (name === 'focusRefreshed') expect(user(Focus, { batch })).toEqual({ ok: true })
  }
  h.engine.run([{ kind: Op.Focus, id: 'other' }])
  expect(h.engine.focusedId).toBe('shell')
  h.abort.abort()
})
