import { expect, mock, test } from 'bun:test'
import { Panel } from '../../../src/desktop/contracts'
import { LayerKind, LayoutMode, MAIN_OUTPUT, WmCommandKind as Op } from '../../../src/wm'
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
  const open = mock(() => child)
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
  await h.start()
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
