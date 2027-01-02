import { expect, mock, spyOn, test } from 'bun:test'
import { overrideCompositorLoadersForTest } from '../../../src/compositor/host'
import { LocalOp } from '../../../src/compositor/local-port'
import { RuntimeCompositorHost } from '../../../src/compositor/tree/runtime-host'
import { WorkerOutType, type WorkerOutMessage } from '../../../src/compositor/worker-protocol'
import { App, Panel, type Windows } from '../../../src/desktop/contracts'
import { LifecycleEvent } from '../../../src/session/host-control'
import { LINE_EDITOR_READS, ShellReadiness } from '../../../src/session/shell-startup'
import type { WaylandRuntimePort } from '../../../src/session/wayland'
import {
  LayerKind,
  LayoutMode,
  MAIN_OUTPUT,
  WindowKind,
  WmCommandKind as Op,
  WmShortcut,
} from '../../../src/wm'
import { commitOf, makeRegistration, makeShmCommit, WINDOW_ID } from '../compositor/host-harness'
import { createTestCompositorChannels } from '../compositor/multi-output-helpers'
import { openFakeTerminal, setFakeTerminalOpener } from '../fixtures/desktop'
import { encode } from '../fixtures/terminal-view'
import { nextMacrotask, stubDesktopWindowApis } from '../ui/desktop-test-helpers'
import { FakeDocument, FakeEvent } from '../wm/fake-dom'
import { desktop } from './live-harness'

const SECOND = 'desktop-2'
const trusted = { isTrusted: true } as MouseEvent

function popup(parent: FakeDocument) {
  const doc = new FakeDocument()
  stubDesktopWindowApis(doc)
  const focus = mock(() => {})
  const child = Object.assign(doc.defaultView, {
    opener: parent.defaultView,
    closed: false,
    focus,
    close: () => {
      child.closed = true
      child.dispatchEvent(new FakeEvent('pagehide'))
    },
  })
  const create = doc.createElement.bind(doc)
  Object.assign(doc, {
    fonts: { load: async () => [], ready: Promise.resolve() },
    createElement(name: string) {
      const node = create(name)
      Object.assign(node.style, { getPropertyPriority: () => '' })
      return node
    },
  })
  return { child, doc, focus }
}

// A first window can move only after init has selected the parser that will move with it.
async function admitFirst({ app }: ReturnType<typeof desktop>) {
  const first = app.boots[0]!.extraHandles[0]!
  const init = app.hostHub!.connect({ pid: 1, generation: 1 })
  init.send('{"role":"init-lifecycle"}\n')
  const address = { tty: first.slavePath, generation: first.generation }
  expect(JSON.parse((await init.readLine())!)).toMatchObject({ console: address })
  init.send(JSON.stringify({ ...address, event: LifecycleEvent.TtyStarted, pid: 7 }) + '\n')
  first.pushOutput(encode(LINE_EDITOR_READS))
  expect(await app.session.firstShell!.ready).toBe(ShellReadiness.Ready)
}

async function setup(wayland?: WaylandRuntimePort) {
  const h = desktop()
  const parent = h.page.roots.main.ownerDocument as unknown as FakeDocument
  const { requestAnimationFrame } = parent.defaultView as unknown as Window
  stubDesktopWindowApis(parent)
  const { child, doc, focus } = popup(parent)
  const activation = { isActive: true }
  const open = mock((): typeof child | null => child)
  Object.assign(parent.defaultView, {
    requestAnimationFrame,
    open,
    navigator: { userActivation: activation },
  })
  setFakeTerminalOpener(async (mount, port) => {
    const view = await openFakeTerminal(mount, port)
    const field = view.inputField()
    return Object.assign(view, {
      async moveTo(next: HTMLElement) {
        next.append(next.ownerDocument.adoptNode(field))
      },
      async prepare() {},
    })
  })
  try {
    await h.start(wayland)
    await admitFirst(h)
  } catch (error) {
    await shutdown()
    throw error
  }
  const primary = h.views[0]!
  const desktops = primary.services.desktops!
  const request = () => desktops.open!(trusted)
  const attach = async () => {
    request()
    expect(open).toHaveBeenCalledWith('', '_blank', 'popup')
    await nextMacrotask()
    expect(h.failure).not.toHaveBeenCalled()
    expect(h.views).toHaveLength(2)
    return h.views[1]!
  }
  async function shutdown() {
    setFakeTerminalOpener()
    await h.shutdown()
  }
  return { h, activation, open, request, attach, shutdown, desktops, primary, child, doc, focus }
}

test('browser desktops need an active gesture and a current windowed presentation', async () => {
  const { h, activation, open, request, desktops, primary, shutdown } = await setup()
  try {
    desktops.open!({ isTrusted: false } as MouseEvent)
    activation.isActive = false
    request()
    activation.isActive = true
    openPanel(primary.wm, Panel.Lock)
    request()
    primary.wm.closeLayer(Panel.Lock)
    const viewport = { ...primary.spaces.current().viewport, width: 390, coarsePointer: true }
    primary.spaces.run({ kind: Op.SetViewport, output: MAIN_OUTPUT, viewport })
    request()
    h.view.dispose()
    request()
    expect(open).not.toHaveBeenCalled()
  } finally {
    await shutdown()
  }
})

test('the two outputs share one preference view until the controls retire', async () => {
  const { h, attach, primary, child, shutdown } = await setup()
  try {
    const { settings, prefs } = primary.services
    using follow = spyOn(settings, 'follow')
    const side = await attach()
    expect(side.services.prefs).toBe(prefs)
    expect(follow).not.toHaveBeenCalled()
    settings.update({ font: 19 })
    await nextMacrotask()
    expect(side.services.prefs.font).toBe(19)
    child.close()
    expect(side.signal.aborted).toBe(true)
    settings.update({ font: 20 })
    await nextMacrotask()
    expect(prefs.font).toBe(20)
    h.mode().following({ extras: [] })
    const replacement = h.views.at(-1)!.services
    expect(replacement.settings).toBe(settings)
    expect(replacement.prefs).not.toBe(prefs)
    expect(follow).toHaveBeenCalledTimes(1)
    settings.update({ font: 21 })
    await nextMacrotask()
    expect(replacement.prefs.font).toBe(21)
    expect(prefs.font).toBe(20)
  } finally {
    await shutdown()
  }
})

test('a secondary uses the same WM, its own workspace and only its live terminal capability', async () => {
  const { h, attach, primary, child, doc, shutdown } = await setup()
  try {
    const side = await attach()
    expect(side.wm).toBe(primary.wm)
    expect(side.services.settings).toBe(primary.services.settings)
    expect(side.services.desktops?.open).toBeUndefined()
    expect(side.services.files()).toBeUndefined()
    expect(side.services.system).toBeUndefined()
    expect(side.services.canOpenTerminal()).toBe(true)
    expect(side.wm.views.keys(doc as unknown as Document)).toBeDefined()
    const first = primary.spaces.current()
    const row = h.page.slots.touchKeys
    expect(row.hidden).toBe(false)
    side.spaces.add()
    side.spaces.run({ kind: Op.SetLayout, output: SECOND, layout: LayoutMode.Tiling })
    expect(side.spaces.current().layout).toBe(LayoutMode.Tiling)
    expect(primary.spaces.current().layout).toBe(first.layout)
    expect(primary.spaces.current().workspaces).toEqual(first.workspaces)
    await side.services.newTerminal()
    await Promise.all(side.pending)
    expect(h.app.boots).toHaveLength(1)
    const id = side.wm.engine.focusedId!
    expect(side.spaces.current().windowIds).toEqual([id])
    expect(side.wm.engine.frame.get().keysVisible).toBe(true)
    expect(row.hidden).toBe(true)
    expect(side.spaces.capture(id).current()).toBe(true)
    expect(primary.spaces.capture(id).current()).toBe(false)
    expect(side.wm.views.mountOf(id)?.ownerDocument).toBe(doc as unknown as Document)
    child.close()
    expect(side.signal.aborted).toBe(true)
    expect(side.services.canOpenTerminal()).toBe(false)
    await side.services.newTerminal()
    await nextMacrotask()
    expect(primary.spaces.current().windowIds).toContain(id)
    expect(row.hidden).toBe(false)
    expect(primary.wm.views.mountOf(id)?.ownerDocument).toBe(h.page.roots.main.ownerDocument)
    expect(primary.wm.views.keys(doc as unknown as Document)).toBeUndefined()
    expect(h.app.boots[0]!.extraHandles).toHaveLength(2)
  } finally {
    await shutdown()
  }
})

function openPanel(wm: Windows, id: typeof Panel.System | typeof Panel.Lock) {
  wm.openLayer({
    id,
    kind: LayerKind.Launcher,
    parentId: null,
    connectionGen: null,
    holdsFocus: true,
    dismissOnEscape: id !== Panel.Lock,
    dismissOnOutside: id !== Panel.Lock,
  })
  expect(wm.engine.focusedId).toBeNull()
}

test('the menu can offer a move while holding focus, then the live mount returns when the phone takes over', async () => {
  const { h, attach, primary, desktops, focus, child, shutdown } = await setup()
  try {
    const side = await attach()
    const { wm } = primary
    const id = wm.engine.focusedId!
    const original = wm.views.mountOf(id)
    openPanel(wm, Panel.System)
    const [link] = desktops.links(id)
    expect(link?.name).toBe('Desktop 2')
    expect(link?.moveLabel).toBe('Move terminal to Desktop 2')
    expect(link?.move).toBeDefined()
    await link!.move!()
    expect(wm.views.mountOf(id)).toBe(original)
    wm.closeLayer(Panel.System)
    link!.focus()
    expect(focus).toHaveBeenCalledTimes(1)
    await link!.move!()
    await nextMacrotask()
    expect(side.spaces.current().windowIds).toEqual([id])
    // The explicit switch and the transfer's own caret handoff each focus this document.
    expect(focus).toHaveBeenCalledTimes(2)
    expect(primary.spaces.current().windowIds).toHaveLength(0)
    expect(side.services.desktops!.links(id)[0]?.name).toBe('Main desktop')
    const viewport = { ...primary.spaces.current().viewport, width: 390, coarsePointer: true }
    primary.spaces.run({ kind: Op.SetViewport, output: MAIN_OUTPUT, viewport })
    expect(child.closed).toBe(true)
    await nextMacrotask()
    expect(primary.spaces.current().windowIds).toEqual([id])
    expect(desktops.links(id)).toHaveLength(0)
    link!.focus()
    await link!.move!()
    expect(focus).toHaveBeenCalledTimes(2)
    expect(wm.views.mountOf(id)?.ownerDocument).toBe(h.page.roots.main.ownerDocument)
    expect(h.app.boots[0]!.extraHandles).toHaveLength(1)
  } finally {
    await shutdown()
  }
})

test('a blocked desktop retries through the host banner and its old action expires', async () => {
  const { h, open, request, shutdown, child } = await setup()
  try {
    open.mockReturnValueOnce(null)
    request()
    await nextMacrotask()
    const retry = h.page.button()!
    expect(retry.textContent).toBe('Retry')
    expect(h.views).toHaveLength(1)
    retry.click()
    await nextMacrotask()
    expect(h.views).toHaveLength(2)
    expect(h.page.button()).toBeUndefined()
    h.view.dispose()
    expect(child.closed).toBe(true)
    retry.click()
    expect(open).toHaveBeenCalledTimes(2)
  } finally {
    await shutdown()
  }
})

test('a replaced document is neither focused nor closed when its desktop is retired', async () => {
  const { h, attach, desktops, primary, focus, child, shutdown } = await setup()
  try {
    const side = await attach()
    const id = primary.wm.engine.focusedId!
    const link = desktops.links(id)[0]!
    Object.assign(child, { document: new FakeDocument() })
    link.focus()
    expect(link.move!()).toBeUndefined()
    expect(side.signal.aborted).toBe(true)
    expect(focus).not.toHaveBeenCalled()
    await nextMacrotask()
    expect(primary.spaces.current().windowIds).toEqual([id])
    expect(primary.wm.engine.frame.get().outputs.size).toBe(1)
    h.view.dispose()
    expect(child.closed).toBe(false)
  } finally {
    await shutdown()
  }
})

test('a held terminal move cannot transfer a new registration of the same element', async () => {
  const { attach, desktops, primary, shutdown } = await setup()
  try {
    await attach()
    const { wm } = primary
    const id = wm.engine.focusedId!
    const mount = wm.views.mountOf(id)!
    openPanel(wm, Panel.System)
    const held = desktops.links(id)[0]!.move!
    expect(wm.views.unregisterMount(id, mount)).toBe(true)
    wm.views.registerMount(id, mount)
    expect(wm.views.refreshMount(id, mount)).toBe(true)
    wm.closeLayer(Panel.System)
    await held()
    await nextMacrotask()
    expect(wm.views.registered(id, mount)).toBe(MAIN_OUTPUT)
    await desktops.links(id)[0]!.move!()
    await nextMacrotask()
    expect(wm.engine.get(id)?.output).toBe(SECOND)
  } finally {
    await shutdown()
  }
})

test('the follower keeps its output across grant refreshes and loses it when grants end', async () => {
  const { h, request, shutdown, child, open } = await setup()
  try {
    h.mode().following({ extras: [] })
    request()
    expect(open).not.toHaveBeenCalled()
    const follower = h.views[1]!
    follower.services.desktops!.open!(trusted)
    await nextMacrotask()
    const side = h.views[2]!
    expect(side.services.canOpenTerminal()).toBe(false)
    await side.services.newTerminal()
    expect(h.app.boots[0]!.extraHandles).toHaveLength(1)
    h.mode().following({ extras: [] })
    expect(side.signal.aborted).toBe(false)
    expect(h.views).toHaveLength(3)
    h.mode().following(undefined)
    expect(side.signal.aborted).toBe(true)
    expect(child.closed).toBe(true)
    await nextMacrotask()
    expect(side.wm.engine.frame.get().outputs.size).toBe(1)
  } finally {
    await shutdown()
  }
})

async function focusSecondaryWithMainFullScreen(app: Awaited<ReturnType<typeof setup>>) {
  const { wm, spaces } = app.primary
  const main = app.h.page.roots.main.ownerDocument
  const id = wm.engine.focusedId!
  expect(wm.views.executeCommand(main, WmShortcut.ToggleFullscreen, id)).toBe(true)
  const side = await app.attach()
  await side.services.newTerminal()
  await Promise.all(side.pending)
  const other = wm.engine.focusedId!
  expect(other).not.toBe(id)
  expect(side.spaces.current().windowIds).toEqual([other])
  return { wm, spaces, main, id, side, other }
}

test('each desktop keeps its own full screen exit and takes focus before toggling it', async () => {
  const app = await setup()
  try {
    const { wm, spaces, main, id, side, other } = await focusSecondaryWithMainFullScreen(app)
    expect(side.spaces.fullScreenTarget()).toBeUndefined()
    const secondary = app.doc as unknown as Document
    expect(wm.views.executeCommand(secondary, WmShortcut.ToggleFullscreen, other)).toBe(true)
    wm.engine.frame.flush()
    const target = spaces.fullScreenTarget()!
    expect(target.id).toBe(id)
    expect(side.spaces.fullScreenTarget()?.id).toBe(other)
    expect(spaces.exitFullScreen(secondary, target)).toBe(false)
    wm.views.setExclusiveInput(app.h.page.roots.main)
    expect(spaces.exitFullScreen(main, target)).toBe(false)
    expect(wm.engine.focusedId).toBe(other)
    wm.views.setExclusiveInput(null)
    expect(spaces.exitFullScreen(main, target)).toBe(true)
    wm.engine.frame.flush()
    expect(wm.engine.focusedId).toBe(id)
    expect(spaces.fullScreenTarget()).toBeUndefined()
    expect(side.spaces.fullScreenTarget()?.id).toBe(other)
    expect(spaces.exitFullScreen(main, target)).toBe(false)
    expect(side.spaces.exitFullScreen(secondary, side.spaces.fullScreenTarget()!)).toBe(true)
    expect(wm.engine.focusedId).toBe(other)
  } finally {
    await app.shutdown()
  }
})

test('a remount during focus cannot turn an old full screen exit into a toggle', async () => {
  const app = await setup()
  try {
    const { wm, spaces, main, id } = await focusSecondaryWithMainFullScreen(app)
    const target = spaces.fullScreenTarget()!
    const mount = wm.views.mountOf(id)!
    const owner = new AbortController()
    wm.engine.frame.subscribe((frame) => {
      if (frame.focusedId !== id) return
      owner.abort()
      expect(wm.views.unregisterMount(id, mount)).toBe(true)
      wm.views.registerMount(id, mount)
      expect(wm.views.refreshMount(id, mount)).toBe(true)
    }, owner.signal)
    expect(spaces.exitFullScreen(main, target)).toBe(false)
    expect(owner.signal.aborted).toBe(true)
    expect(target.current()).toBe(false)
    expect(spaces.fullScreenTarget()?.current()).toBe(true)
    expect(spaces.exitFullScreen(main, spaces.fullScreenTarget()!)).toBe(true)
    expect(spaces.currentFrame().windows.get(id)?.fullscreen).toBe(false)
  } finally {
    await app.shutdown()
  }
})

/** PageHost starts its real lazy compositor. Only the worker transport and display are in memory. */
async function guestDesktop() {
  const { worker, display, wayland, closeChannels } = createTestCompositorChannels()
  class Runtime extends RuntimeCompositorHost {
    constructor(...[options, activation]: ConstructorParameters<typeof RuntimeCompositorHost>) {
      super({ ...options, createWorker: () => worker }, activation)
    }
  }
  const restore = overrideCompositorLoadersForTest({
    loadRuntime: async () => ({ RuntimeCompositorHost: Runtime }),
  })
  const receive = (data: WorkerOutMessage) =>
    worker.onmessage!({ data } as MessageEvent<WorkerOutMessage>)
  let app: Awaited<ReturnType<typeof setup>> | undefined
  async function shutdown() {
    restore()
    closeChannels()
    await app?.shutdown()
  }
  try {
    app = await setup(wayland)
    wayland.listenerPort.onmessage!(new MessageEvent('message', { data: { op: LocalOp.Accepted } }))
    await nextMacrotask()
    receive({
      type: WorkerOutType.ToplevelRegistered,
      registration: makeRegistration({ appId: App.Files }),
    })
    receive(commitOf(makeShmCommit(240, 180)))
    await nextMacrotask()
    const { wm } = app.primary
    wm.engine.frame.flush()
    expect(wm.engine.focusedId).toBe(WINDOW_ID)
    const mount = wm.views.mountOf(WINDOW_ID)!
    expect(wm.views.registered(WINDOW_ID, mount)).toBe(MAIN_OUTPUT)
    return { ...app, wm, mount, display, shutdown }
  } catch (error) {
    await shutdown()
    throw error
  }
}

test('the system menu moves a mapped guest in both directions through the page compositor', async () => {
  const { desktops, wm, attach, mount, display, shutdown } = await guestDesktop()
  try {
    expect(desktops.links(WINDOW_ID)).toHaveLength(0)
    const side = await attach()
    const main = mount.ownerDocument
    openPanel(wm, Panel.System)
    const link = desktops.links(WINDOW_ID)[0]!
    expect(link.moveLabel).toBe('Move window to Desktop 2')
    expect(link.move!()).toBeUndefined()
    expect(display.rebinds).toHaveLength(0)
    wm.closeLayer(Panel.System)
    expect(await link.move!()).toBe(true)
    expect(wm.views.registered(WINDOW_ID, mount)).toBe(SECOND)
    expect(display.rebinds[0]?.canvas.ownerDocument).toBe(mount.ownerDocument)
    expect(mount.ownerDocument).not.toBe(main)
    openPanel(wm, Panel.System)
    const back = side.services.desktops!.links(WINDOW_ID)[0]!
    expect(back.moveLabel).toBe('Move window to Main desktop')
    wm.closeLayer(Panel.System)
    expect(await back.move!()).toBe(true)
    expect(wm.views.registered(WINDOW_ID, mount)).toBe(MAIN_OUTPUT)
    expect(mount.ownerDocument).toBe(main)
    expect(link.move!()).toBeUndefined()
    expect(display.rebinds).toHaveLength(2)
  } finally {
    await shutdown()
  }
})

test.each([WindowKind.Terminal, WindowKind.Wayland])(
  'drawing %s moves leaves a replaced document alone until activation',
  async (kind) => {
    const app = kind === WindowKind.Wayland ? await guestDesktop() : await setup()
    const { desktops, primary, child, h } = app
    try {
      const side = await app.attach()
      const { wm, spaces } = primary
      const id = wm.engine.focusedId!
      const mount = wm.views.mountOf(id)!
      openPanel(wm, Panel.System)
      const held = desktops.links(id)[0]!.move!
      Object.assign(child, { document: new FakeDocument() })
      spaces.run({ kind: Op.UpdateWindow, id, title: 'Renamed window' })
      const { outputs } = h.context().wm
      using source = spyOn(outputs.main, 'current')
      using target = spyOn(outputs.get(SECOND)!, 'current')
      expect(desktops.links(id)[0]?.name).toBe('Desktop 2')
      expect(source).not.toHaveBeenCalled()
      expect(target).not.toHaveBeenCalled()
      expect(side.signal.aborted).toBe(false)
      wm.closeLayer(Panel.System)
      expect(held()).toBeUndefined()
      expect(side.signal.aborted).toBe(true)
      await nextMacrotask()
      expect(wm.views.registered(id, mount)).toBe(MAIN_OUTPUT)
      expect(child.closed).toBe(false)
    } finally {
      await app.shutdown()
    }
  },
)

test('the system menu cannot take a guest from an unfocused, locked or retired desktop', async () => {
  const { h, desktops, wm, attach, display, shutdown } = await guestDesktop()
  try {
    const side = await attach()
    const move = desktops.links(WINDOW_ID)[0]!.move!
    await side.services.newTerminal()
    await Promise.all(side.pending)
    expect(wm.engine.focusedId).not.toBe(WINDOW_ID)
    openPanel(wm, Panel.System)
    expect(desktops.links(WINDOW_ID)[0]?.move).toBeUndefined()
    wm.closeLayer(Panel.System)
    expect(move()).toBeUndefined()
    wm.engine.run([{ kind: Op.Focus, id: WINDOW_ID }])
    openPanel(wm, Panel.Lock)
    expect(desktops.links(WINDOW_ID)[0]?.move).toBeUndefined()
    expect(move()).toBeUndefined()
    wm.closeLayer(Panel.Lock)
    const current = desktops.links(WINDOW_ID)[0]!.move!
    h.view.dispose()
    expect(current()).toBeUndefined()
    expect(side.signal.aborted).toBe(true)
    expect(display.rebinds).toHaveLength(0)
  } finally {
    await shutdown()
  }
})

test('only a front top level with its compositor mount gets a window move', async () => {
  const { desktops, wm, attach, mount, display, shutdown } = await guestDesktop()
  try {
    await attach()
    const move = desktops.links(WINDOW_ID)[0]!.move!
    for (const appId of [App.Files, App.Settings]) {
      const root = document.createElement('div')
      wm.views.registerMount(appId, root)
      wm.engine.run([{ kind: Op.AddWindow, id: appId, appId, windowKind: WindowKind.App }])
      expect(desktops.links(appId)[0]?.move).toBeUndefined()
      expect(desktops.links(WINDOW_ID)[0]?.move).toBeUndefined()
      expect(move()).toBeUndefined()
      wm.removeWindow(appId, root)
    }
    expect(wm.views.unregisterMount(WINDOW_ID, mount)).toBe(true)
    expect(desktops.links(WINDOW_ID)[0]?.move).toBeUndefined()
    const other = document.createElement('div')
    wm.views.registerMount(WINDOW_ID, other)
    expect(wm.views.refreshMount(WINDOW_ID, other)).toBe(true)
    expect(desktops.links(WINDOW_ID)[0]?.move).toBeUndefined()
    expect(move()).toBeUndefined()
    expect(wm.views.unregisterMount(WINDOW_ID, other)).toBe(true)
    wm.views.registerMount(WINDOW_ID, mount)
    expect(wm.views.refreshMount(WINDOW_ID, mount)).toBe(true)
    openPanel(wm, Panel.System)
    const captured = desktops.links(WINDOW_ID)[0]!.move!
    expect(wm.views.unregisterMount(WINDOW_ID, mount)).toBe(true)
    wm.views.registerMount(WINDOW_ID, mount)
    expect(wm.views.refreshMount(WINDOW_ID, mount)).toBe(true)
    expect(desktops.links(WINDOW_ID)[0]?.move).toBeUndefined()
    wm.closeLayer(Panel.System)
    expect(captured()).toBeUndefined()
    expect(move()).toBeUndefined()
    expect(desktops.links(WINDOW_ID)[0]?.move).toBeDefined()
    expect(display.rebinds).toHaveLength(0)
  } finally {
    await shutdown()
  }
})

test('a captured move cannot outlive the boot, input permission or target document', async () => {
  const { h, desktops, wm, attach, child, display, shutdown } = await guestDesktop()
  try {
    const side = await attach()
    const move = desktops.links(WINDOW_ID)[0]!.move!
    using session = spyOn(h.context(), 'session')
    session.mockReturnValueOnce(undefined)
    expect(move()).toBeUndefined()
    wm.views.setExclusiveInput(h.page.roots.main)
    expect(move()).toBeUndefined()
    wm.views.setExclusiveInput(null)
    wm.openLayer({
      id: 'power',
      kind: LayerKind.Confirm,
      parentId: null,
      connectionGen: null,
      holdsFocus: false,
      dismissOnEscape: true,
      dismissOnOutside: false,
    })
    expect(wm.engine.focusedId).toBe(WINDOW_ID)
    expect(desktops.links(WINDOW_ID)[0]?.move).toBeUndefined()
    expect(move()).toBeUndefined()
    wm.closeLayer('power')
    Object.assign(child, { document: new FakeDocument() })
    expect(move()).toBeUndefined()
    expect(side.signal.aborted).toBe(true)
    await nextMacrotask()
    expect(display.rebinds).toHaveLength(0)
    expect(wm.engine.get(WINDOW_ID)?.output).toBe(MAIN_OUTPUT)
  } finally {
    await shutdown()
  }
})

test('a failed menu move reports failure and only the restored registration can retry', async () => {
  const { desktops, wm, attach, mount, display, shutdown } = await guestDesktop()
  try {
    await attach()
    const move = desktops.links(WINDOW_ID)[0]!.move!
    display.holdRebind = true
    const result = move()
    expect(display.inFlightRebinds).toBe(1)
    expect(desktops.links(WINDOW_ID)[0]?.move).toBeUndefined()
    display.holdRebind = false
    display.failRebinds(new Error('Lost destination'))
    expect(await result).toBe(false)
    expect(wm.views.registered(WINDOW_ID, mount)).toBe(MAIN_OUTPUT)
    expect(move()).toBeUndefined()
    expect(await desktops.links(WINDOW_ID)[0]!.move!()).toBe(true)
    expect(wm.views.registered(WINDOW_ID, mount)).toBe(SECOND)
  } finally {
    await shutdown()
  }
})
