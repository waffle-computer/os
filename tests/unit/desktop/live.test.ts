import { expect, mock, spyOn, test } from 'bun:test'
import { App, matchesApp, TITLE_HEIGHT } from '../../../src/desktop/contracts'
import { LINE_EDITOR_READS, ShellReadiness } from '../../../src/session/shell-startup'
import { desktopSnapshot } from '../../../src/ui/desktop'
import { PowerMode } from '../../../src/ui/stage'
import { ShellWm } from '../../../src/ui/shell/wm'
import {
  CardLook,
  LayoutMode,
  MAIN_OUTPUT,
  WindowKind,
  WmCommandKind as Op,
  WmShortcut,
} from '../../../src/wm'
import { installPageGlobals } from '../fixtures/page-globals'
import { encode } from '../fixtures/terminal-view'
import { FakeEvent, type FakeDocument } from '../wm/fake-dom'
import { desktop, holdWallpaper } from './live-harness'

test('the shell takes early typing once while the wallpaper still holds back the desktop controls', async () => {
  using present = spyOn(ShellWm.prototype, 'present')
  const wallpaper = holdWallpaper()
  const h = desktop()
  const { wm, terminals, main } = h.context()
  using admit = spyOn(terminals, 'openFirst')
  try {
    await h.start()
    expect(present).toHaveBeenCalledTimes(1)
    expect(admit).toHaveBeenCalledTimes(1)
    expect(wallpaper.decode).toHaveBeenCalledTimes(1)
    expect(h.views).toHaveLength(0)
    expect(h.mode().coversSystemLog).toBe(true)
    expect(main.dataset.theme).toBeUndefined()
    expect(h.page.roots.console.hidden).toBe(true)
    expect(h.mode().toggleOverview()).toBe(false)
    h.mode().newTerminal()
    expect(h.app.boots).toHaveLength(1)
    const boot = h.app.boots[0]!
    expect(boot.extraHandles).toHaveLength(1)
    const tty = boot.extraHandles[0]!
    const terminal = wm.engine.frame.get().windows.get(wm.engine.focusedId!)!
    const mount = wm.views.mountOf(terminal.id)
    expect(mount?.parentElement).toBeTruthy()
    expect(terminal).toMatchObject({
      titleBarHeightPx: TITLE_HEIGHT,
      kind: WindowKind.Terminal,
      appId: '',
    })
    expect(matchesApp(terminal, App.Terminal)).toBe(true)
    expect(matchesApp({ kind: WindowKind.Wayland, appId: App.Terminal }, App.Terminal)).toBe(false)
    expect(matchesApp({ kind: WindowKind.Wayland, appId: App.Files }, App.Files)).toBe(false)
    expect(tty.writes).toEqual([])
    expect(h.page.status.textContent).toBe('Starting shell…')
    const doc = main.ownerDocument as unknown as FakeDocument
    const field = doc.activeElement!
    expect(field.tagName).toBe('TEXTAREA')
    const close = { altKey: true, shiftKey: true, key: 'Q', code: 'KeyQ' }
    field.dispatchEvent(new FakeEvent('keydown', close))
    field.dispatchEvent(new FakeEvent('keyup', close))
    expect(wm.engine.focusedId).toBe(terminal.id)

    const delivered = Promise.withResolvers<void>()
    const send = tty.terminal.write.bind(tty.terminal)
    using write = spyOn(tty.terminal, 'write').mockImplementation((bytes) => {
      const count = send(bytes)
      delivered.resolve()
      return count
    })
    const init = h.app.hostHub!.connect({ pid: 1, generation: 1 })
    init.send('{"role":"init-lifecycle"}\n')
    expect(JSON.parse((await init.readLine())!)).toMatchObject({ console: { tty: tty.slavePath } })
    init.send(
      JSON.stringify({
        event: 'tty-started',
        tty: tty.slavePath,
        generation: tty.generation,
        pid: 7,
      }) + '\n',
    )
    tty.pushOutput(encode(LINE_EDITOR_READS))
    expect(await h.app.session.firstShell!.ready).toBe(ShellReadiness.Ready)
    await delivered.promise
    expect(write).toHaveBeenCalledTimes(1)
    expect(tty.writes).toEqual([encode('early input')])
    expect(h.page.status.textContent).toStartWith('Ready · ')
    expect(h.mode().coversSystemLog).toBe(true)
    expect(h.views).toHaveLength(0)
    wallpaper.release()
    await h.view.mounted
    const { services, signal, pending } = h.views[0]!
    await Promise.all(pending)
    expect(h.mode().coversSystemLog).toBe(false)
    expect(doc.activeElement).toBe(field)
    expect(wm.views.mountOf(terminal.id)).toBe(mount)
    expect(admit).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledTimes(1)
    expect(main.style.getPropertyValue('--wall')).toContain(services.settings.snapshot().wall.url)
    expect(services.openEditor).toBeUndefined()
    expect(services.programs?.()).toEqual([])
    expect(services.files()?.state.entries).toEqual([])
    expect(services.canOpenTerminal()).toBe(true)
    expect(services.progress?.()).toBe('')

    h.view.dispose()
    expect(signal.aborted).toBe(true)
    expect(services.files()).toBeUndefined()
    expect(wm.views.mountOf(terminal.id)).toBe(mount)
    await services.newTerminal()
    expect(boot.extraHandles).toHaveLength(1)
    await h.attach().mounted
    const next = h.views[1]!
    expect(next.wm).toBe(wm)
    expect(present).toHaveBeenCalledTimes(2)
    expect(wm.views.mountOf(terminal.id)).toBe(mount)
    expect(boot.extraHandles).toHaveLength(1)
    await Promise.all(next.pending)
    await next.services.newTerminal()
    await Promise.all(next.pending)
    expect(boot.extraHandles).toHaveLength(2)
    expect(wm.engine.windowIds).toHaveLength(2)
    expect(wm.engine.focusedId).not.toBe(terminal.id)
    h.lock()
    await next.services.newTerminal()
    expect(boot.extraHandles).toHaveLength(2)
    expect(h.mode().toggleOverview()).toBe(false)
    expect(h.failure).not.toHaveBeenCalled()
  } finally {
    wallpaper.release()
    await h.shutdown()
  }
})

test('reattaching a retained stage does not save its layout over a newer choice', async () => {
  let saved = JSON.stringify({ layout: LayoutMode.Floating })
  const setItem = mock((_key: string, value: string) => {
    saved = value
  })
  installPageGlobals({ localStorage: { getItem: () => saved, setItem } })
  const h = desktop()
  try {
    await h.start()
    h.view.dispose()
    saved = JSON.stringify({ layout: LayoutMode.Tiling })
    setItem.mockClear()
    await h.attach().mounted
    const { spaces, services, pending } = h.views[1]!
    await Promise.all(pending)
    spaces.add()
    expect(setItem).not.toHaveBeenCalled()
    expect(services.settings.snapshot().layout).toBe(LayoutMode.Floating)
    spaces.run({ kind: Op.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Scrolling })
    expect(JSON.parse(saved).layout).toBe(LayoutMode.Scrolling)
    expect(setItem).toHaveBeenCalledTimes(1)
  } finally {
    await h.shutdown()
  }
})

test('view swaps preserve the selected layout and a single workspace after the others were removed', async () => {
  const h = desktop()
  try {
    await h.start()
    const { spaces, wm } = h.views[0]!
    for (const space of spaces.current().workspaces.slice(1)) spaces.remove(space.id)
    wm.setLayout(LayoutMode.Scrolling)
    h.view.dispose()
    await h.attach().mounted
    const next = h.views[1]!
    await Promise.all(next.pending)
    expect(next.spaces.current().workspaces).toHaveLength(1)
    expect(next.spaces.current().layout).toBe(LayoutMode.Scrolling)
    expect(next.wm.engine.frame.get().windows.size).toBe(1)
  } finally {
    await h.shutdown()
  }
})

test('a live view restores the selected empty desktop and both terminals on their own desktops', async () => {
  const h = desktop()
  try {
    await h.start()
    const { spaces, wm, services, pending } = h.views[0]!
    const first = wm.engine.focusedId!
    await services.newTerminal()
    await Promise.all(pending)
    const second = wm.engine.focusedId!
    expect(second).not.toBe(first)
    const other = spaces.current().workspaces[1]!.id
    spaces.move(second, other)
    spaces.add()
    const empty = spaces.current().workspaces.at(-1)!.id
    spaces.reorder(empty, 1)
    spaces.select(empty)
    const before = spaces.current()
    expect(before.workspaces.map((space) => space.windowIds)).toEqual([[first], [], [second], []])
    const terminals = [first, second].map((id) => ({ id, mount: wm.views.mountOf(id) }))

    h.view.dispose()
    await h.attach().mounted
    const next = h.views[1]!
    await Promise.all(next.pending)
    expect(next.spaces.current()).toMatchObject({
      activeWorkspaceId: empty,
      workspaces: before.workspaces,
      windowIds: [],
    })
    expect(wm.engine.focusedId).toBeNull()
    for (const { id, mount } of terminals) {
      next.spaces.focus(id)
      expect(next.spaces.current().windowIds).toEqual([id])
      expect(wm.engine.focusedId).toBe(id)
      expect(mount).toBeDefined()
      expect(next.wm.views.mountOf(id)).toBe(mount)
    }
    expect(h.app.boots).toHaveLength(1)
    expect(h.app.boots[0]!.extraHandles).toHaveLength(2)
  } finally {
    await h.shutdown()
  }
})

test('the live app, layer and system intents reach the attached host only', async () => {
  const h = desktop()
  try {
    await h.start()
    const { wm, services } = h.views[0]!
    const ctx = h.context()
    const system = services.system!
    using copy = spyOn(ctx, 'confirmClipboard')
    using power = spyOn(ctx, 'power').mockImplementation(() => {})
    expect(system.clipboardPending()).toBe(false)
    system.confirmClipboard()
    expect(copy).not.toHaveBeenCalled()
    h.mode().setPendingClipboard(true)
    expect(system.clipboardPending()).toBe(true)
    system.confirmClipboard()
    expect(copy).toHaveBeenCalledTimes(1)
    system.reboot()
    system.powerOff()
    expect(power.mock.calls).toEqual([
      [PowerMode.Reboot, true],
      [PowerMode.PowerOff, true],
    ])
    const id = 'files'
    const root = document.createElement('div')
    wm.views.registerMount(id, root)
    wm.engine.run([{ kind: Op.AddWindow, id, appId: App.Files, windowKind: WindowKind.App }])
    expect(h.focus.mock.calls).toEqual([[id]])
    expect(wm.engine.frame.get().keysVisible).toBe(false)
    services.restoreFocus()
    expect(h.focus.mock.calls).toEqual([[id], [id]])
    expect(wm.views.executeCommand(document, WmShortcut.CloseFocused, id)).toBe(true)
    expect(h.close.mock.calls).toEqual([[id]])
    wm.removeWindow(id, root)
    expect(wm.engine.frame.get().keysVisible).toBe(true)
    expect(wm.views.executeCommand(document, WmShortcut.ToggleOverview, null)).toBe(true)
    expect(h.overview).toHaveBeenCalledTimes(1)
    h.view.dispose()
    system.confirmClipboard()
    system.reboot()
    await services.newTerminal()
    expect(power).toHaveBeenCalledTimes(2)
    expect(copy).toHaveBeenCalledTimes(1)
    expect(h.app.boots[0]!.extraHandles).toHaveLength(1)
  } finally {
    await h.shutdown()
  }
})

test('followers and a stopped desktop drop local disk, power and launch capabilities', async () => {
  const h = desktop()
  try {
    await h.start()
    const original = h.views[0]!
    const files = original.services.files()!
    expect(files).toBeDefined()
    const mode = h.mode()
    mode.following({ extras: [] })
    mode.following({ extras: [] })
    expect(h.views).toHaveLength(2)
    const follower = h.views[1]!
    expect(original.signal.aborted).toBe(true)
    expect(original.services.files()).toBeUndefined()
    expect(follower.services.files()).toBeUndefined()
    expect(follower.services.system).toBeUndefined()
    expect(follower.services.programs).toBeUndefined()
    expect(follower.services.canOpenTerminal()).toBe(false)
    expect(follower.services.openEditor).toBeUndefined()
    await follower.services.newTerminal()
    mode.newTerminal()
    expect(h.app.boots[0]!.extraHandles).toHaveLength(1)
    mode.following(undefined)
    expect(follower.signal.aborted).toBe(true)
    expect(h.page.roots.console.hidden).toBe(false)
    expect(mode.toggleOverview()).toBe(false)
    mode.stopped()
    expect(h.page.roots.main.dataset.theme).toBeUndefined()
  } finally {
    await h.shutdown()
  }
})

test('a rejected controls mount releases the appearance binding and still admits the first shell', async () => {
  const h = desktop()
  try {
    h.reject()
    await h.start()
    const { services, signal, wm } = h.views[0]!
    expect(h.failure).toHaveBeenCalledTimes(1)
    expect(signal.aborted).toBe(true)
    expect(h.page.roots.main.dataset.theme).toBeUndefined()
    const previous = h.page.roots.stage.style.getPropertyValue('--wos-terminal-background')
    services.settings.update({ font: 21 })
    expect(h.page.roots.main.style.getPropertyValue('--font')).toBe('')
    expect(h.page.roots.stage.style.getPropertyValue('--wos-terminal-background')).toBe(previous)
    expect(h.app.boots[0]!.extraHandles).toHaveLength(1)
    expect(wm.engine.frame.get().windows.size).toBe(1)
    expect(h.page.roots.stage.inert).toBe(true)
  } finally {
    await h.shutdown()
  }
})

test('a saved command cannot target a replacement mount or run through a retired presentation', async () => {
  const h = desktop()
  try {
    await h.start()
    const { wm, spaces } = h.views[0]!
    const id = 'same-id'
    const open = () => {
      const mount = document.createElement('div')
      wm.views.registerMount(id, mount)
      spaces.run({ kind: Op.AddWindow, id, windowKind: WindowKind.App, appId: App.Files })
      return mount
    }
    const original = open()
    const captured = spaces.capture(id)
    expect(captured.current()).toBe(true)
    wm.removeWindow(id, original)
    const replacement = open()
    expect(wm.engine.focusedId).toBe(id)
    expect(captured.current()).toBe(false)
    const current = spaces.capture(id)
    expect(current.current()).toBe(true)
    h.view.dispose()
    expect(current.current()).toBe(false)
    wm.removeWindow(id, replacement)
  } finally {
    await h.shutdown()
  }
})

test('a late Home cannot publish into the replacement view or start a watch', async () => {
  const h = desktop()
  const opened = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const session = h.app.session
  const open = session.openDesktopFiles.bind(session)
  const watch = mock(async () => {})
  using files = spyOn(session, 'openDesktopFiles').mockImplementationOnce(async (signal) => {
    const port = await open(signal)
    opened.resolve()
    await release.promise
    return { ...port, watch }
  })
  try {
    const starting = h.start()
    await opened.promise
    const previous = h.views[0]!
    expect(previous.services.files()).toBeUndefined()
    h.view.dispose()
    await h.attach().mounted
    const current = h.views[1]!
    await Promise.all(current.pending)
    const model = current.services.files()
    expect(model).toBeDefined()
    release.resolve()
    await starting
    expect(files).toHaveBeenCalledTimes(2)
    expect(watch).not.toHaveBeenCalled()
    expect(previous.services.files()).toBeUndefined()
    expect(current.services.files()).toBe(model)
    expect(current.wm.engine.windowIds).toHaveLength(1)
  } finally {
    release.resolve()
    await h.shutdown()
  }
})

test('only a current phone presentation can change the live picker and persist it', async () => {
  const h = desktop()
  try {
    await h.start()
    const { spaces, services, wm } = h.views[0]!
    const { cards } = services
    cards.choose(CardLook.SideBySide)
    expect(cards.current()).toBe(CardLook.Stacked)
    expect(h.onCardLookChange).not.toHaveBeenCalled()
    const viewport = { ...spaces.current().viewport, coarsePointer: true, width: 390 }
    spaces.run({ kind: Op.SetViewport, output: MAIN_OUTPUT, viewport })
    expect(wm.toggleOverview()).toBe(true)
    cards.choose(CardLook.SideBySide)
    expect(wm.views.cardLook).toBe(CardLook.SideBySide)
    expect(cards.current()).toBe(CardLook.SideBySide)
    expect(desktopSnapshot()?.overviewOpen).toBe(true)
    h.view.dispose()
    cards.choose(CardLook.Overlap)
    await h.attach().mounted
    await Promise.all(h.views[1]!.pending)
    expect(h.views[1]!.services.cards.current()).toBe(CardLook.SideBySide)
    expect(h.onCardLookChange.mock.calls).toEqual([[CardLook.SideBySide]])
  } finally {
    await h.shutdown()
  }
})
