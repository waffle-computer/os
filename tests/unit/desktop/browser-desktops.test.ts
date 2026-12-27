import { expect, mock, test } from 'bun:test'
import { Panel } from '../../../src/desktop/contracts'
import {
  LayerKind,
  LayoutMode,
  MAIN_OUTPUT,
  WmCommandKind as Op,
  WmShortcut,
} from '../../../src/wm'
import { openFakeTerminal, setFakeTerminalOpener } from '../fixtures/desktop'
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

async function setup() {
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
    const field = mount.querySelector('textarea')!
    return {
      ...view,
      async moveTo(next: HTMLElement) {
        next.append(next.ownerDocument.adoptNode(field))
      },
      async prepare() {},
    }
  })
  try {
    await h.start()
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
    primary.wm.openLayer({
      id: Panel.Lock,
      kind: LayerKind.Launcher,
      parentId: null,
      connectionGen: null,
      holdsFocus: true,
      dismissOnEscape: false,
      dismissOnOutside: false,
    })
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
    side.spaces.add()
    side.spaces.run({ kind: Op.SetLayout, output: SECOND, layout: LayoutMode.Tiling })
    expect(side.spaces.current().layout).toBe(LayoutMode.Tiling)
    expect(primary.spaces.current().layout).toBe(first.layout)
    expect(primary.spaces.current().workspaces).toEqual(first.workspaces)
    side.services.newTerminal()
    await Promise.all(side.pending)
    expect(h.app.boots).toHaveLength(1)
    const id = side.wm.engine.focusedId!
    expect(side.spaces.current().windowIds).toEqual([id])
    expect(side.spaces.capture(id).current()).toBe(true)
    expect(primary.spaces.capture(id).current()).toBe(false)
    expect(side.wm.views.mountOf(id)?.ownerDocument).toBe(doc as unknown as Document)
    child.close()
    expect(side.signal.aborted).toBe(true)
    expect(side.services.canOpenTerminal()).toBe(false)
    side.services.newTerminal()
    await nextMacrotask()
    expect(primary.spaces.current().windowIds).toContain(id)
    expect(primary.wm.views.mountOf(id)?.ownerDocument).toBe(h.page.roots.main.ownerDocument)
    expect(primary.wm.views.keys(doc as unknown as Document)).toBeUndefined()
    expect(h.app.boots[0]!.extraHandles).toHaveLength(2)
  } finally {
    await shutdown()
  }
})

test('the menu can offer a move while holding focus, then the live mount returns when the phone takes over', async () => {
  const { h, attach, primary, desktops, focus, child, shutdown } = await setup()
  try {
    const side = await attach()
    const { wm } = primary
    const id = wm.engine.focusedId!
    const original = wm.views.mountOf(id)
    wm.openLayer({
      id: Panel.System,
      kind: LayerKind.Launcher,
      parentId: null,
      connectionGen: null,
      holdsFocus: true,
      dismissOnEscape: true,
      dismissOnOutside: true,
    })
    expect(wm.engine.focusedId).toBeNull()
    const [link] = desktops.links(id)
    expect(link?.name).toBe('Desktop 2')
    expect(link?.move).toBeDefined()
    link!.move!()
    expect(wm.views.mountOf(id)).toBe(original)
    wm.closeLayer(Panel.System)
    link!.focus()
    expect(focus).toHaveBeenCalledTimes(1)
    link!.move!()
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
    link!.move!()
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
    link.move!()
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
    side.services.newTerminal()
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
  side.services.newTerminal()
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
