import { BootOutcomeKind } from '@waffle-os/runtime'
import { expect, mock, spyOn, test } from 'bun:test'
import { Workspaces } from '../../../src/desktop/actions'
import {
  App,
  matchesApp,
  Panel,
  TITLE_HEIGHT,
  type DesktopHost,
  type Windows,
} from '../../../src/desktop/contracts'
import { desktopParts } from '../../../src/desktop/decoration'
import { LiveDesktop } from '../../../src/desktop/live'
import { onRelease } from '../../../src/desktop/lifetime'
import { BootFamily } from '../../../src/session/catalog'
import { LINE_EDITOR_READS, ShellReadiness } from '../../../src/session/shell-startup'
import { Phase } from '../../../src/session/state'
import { defaultParts } from '../../../src/ui/defaults'
import { createShellHost } from '../../../src/ui/page-host'
import { SessionStart } from '../../../src/ui/session-start'
import { PowerMode, type DesktopPresentation, type ShellUiContext } from '../../../src/ui/shell/ui'
import { ShellWm } from '../../../src/ui/shell/wm'
import {
  CardLook,
  type CardLookValue,
  LayoutMode,
  MAIN_OUTPUT,
  ShellMode,
  WindowKind,
  WmCommandKind as Op,
  WmShortcut,
} from '../../../src/wm'
import { fixture } from '../fixture'
import {
  desktopPage,
  openControlledFakeTerminal,
  prepareControlledFakeTerminal,
} from '../fixtures/desktop'
import { encode } from '../fixtures/terminal-view'
import { makeUnit } from '../fixtures/payloads'

await mock.module('../../../src/terminal/terminal', () => ({
  openTerminal: openControlledFakeTerminal,
  prepareTerminal: prepareControlledFakeTerminal,
}))

interface Installed {
  readonly services: DesktopHost
  readonly wm: Windows
  readonly signal: AbortSignal
  readonly spaces: Workspaces
  readonly pending: Promise<unknown>[]
}

/** Run PageHost, ShellBinding, ShellWm, Terminals and Session. Only the renderers are absent. */
function desktop() {
  const app = fixture()
  const page = desktopPage()
  const { roots, slots } = page
  Object.assign(roots.main.style, { getPropertyPriority: () => '' })
  const views: Installed[] = []
  const onCardLookChange = mock((_look: CardLookValue) => {})
  const close = mock((_id: string) => {})
  const focus = mock((_id: string | null) => {})
  const overview = mock(() => true)
  const dismissed = mock((_id: string) => true)
  const failure = mock((_error: unknown) => {})
  let locked = false
  let reject = false
  let context: ShellUiContext
  let mode: LiveDesktop
  const mount: ConstructorParameters<typeof LiveDesktop>[1] = (
    main,
    stage,
    wm,
    services,
    signal,
  ) => {
    expect(stage).toBe(roots.stage)
    expect(main).toBe(roots.main)
    expect(wm).toBe(context.wm)
    const spaces = new Workspaces(wm, signal)
    const pending: Promise<unknown>[] = []
    views.push({ services, signal, wm, spaces, pending })
    onRelease(signal, services.settings.bind(main, services.setTerminalAppearance))
    if (reject) throw new Error('Interrupted controls')
    spaces.initialize(services.settings.snapshot().layout)
    return {
      clients: { closeRequested: close, focus },
      activePanel: () => (locked ? Panel.Lock : undefined),
      dismiss() {},
      overview,
      layerDismissed: dismissed,
      perform(operation) {
        pending.push(operation)
      },
    }
  }
  const presentation: DesktopPresentation = {
    titleBarHeightPx: TITLE_HEIGHT,
    parts: desktopParts,
    mount(ctx) {
      context = ctx
      mode = new LiveDesktop(ctx, mount)
      return mode
    },
  }
  const host = createShellHost(
    {
      roots,
      mode: ShellMode.Desktop,
      pageKeys: true,
      onPresentationError: failure,
      onCardLookChange,
    },
    { presentation },
  )
  const attach = () => host.attach(slots, defaultParts)
  const view = attach()

  async function start() {
    const open = SessionStart.prototype.open
    using load = spyOn(SessionStart.prototype, 'open').mockImplementation(function (
      this: SessionStart,
    ) {
      return open.call(this, async () => app.session)
    })
    using compositor = spyOn(app.session, 'openWayland').mockRejectedValue(
      new Error('No browser Worker'),
    )
    using boot = spyOn(app.session, 'open')
    const starting = host.start()
    expect(views).toEqual([])
    expect(roots.console.hidden).toBe(false)
    page.type('early input')
    await starting
    expect(load).toHaveBeenCalledTimes(1)
    expect(boot).toHaveBeenCalledTimes(1)
    await boot.mock.results[0]!.value
    expect(compositor).toHaveBeenCalledTimes(1)
    expect(app.session.state.phase).toBe(Phase.Ready)
    await Promise.all(views[0]!.pending)
  }
  return {
    app,
    attach,
    view,
    page,
    host,
    start,
    views,
    close,
    onCardLookChange,
    focus,
    overview,
    dismissed,
    failure,
    context: () => context,
    mode: () => mode,
    lock: (value = true) => {
      locked = value
    },
    reject: () => {
      reject = true
    },
    async shutdown() {
      app.boots[0]?.resolveOutcome({ kind: BootOutcomeKind.STOPPED })
      await host.shutdown()
    },
  }
}

test('the live presentation takes one first shell, keeps queued input and adds terminals through the page', async () => {
  using present = spyOn(ShellWm.prototype, 'present')
  const h = desktop()
  try {
    await h.start()
    const { wm, services, signal } = h.views[0]!
    expect(present).toHaveBeenCalledTimes(1)
    expect(h.page.roots.console.hidden).toBe(true)
    expect(services.openEditor).toBeUndefined()
    expect(services.programs).toBeUndefined()
    expect(services.files()?.state.entries).toEqual([])
    expect(services.canOpenTerminal()).toBe(true)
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
    expect(services.progress?.()).toBe(h.page.status.textContent)
    expect(services.progress?.()).toBe('Starting shell…')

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
    expect(services.progress?.()).toBe('')
    expect(h.page.status.textContent).toStartWith('Ready · ')

    h.view.dispose()
    expect(signal.aborted).toBe(true)
    expect(services.files()).toBeUndefined()
    expect(wm.views.mountOf(terminal.id)).toBe(mount)
    services.newTerminal()
    expect(boot.extraHandles).toHaveLength(1)
    h.attach()
    const next = h.views[1]!
    expect(next.wm).toBe(wm)
    expect(present).toHaveBeenCalledTimes(2)
    expect(wm.views.mountOf(terminal.id)).toBe(mount)
    expect(boot.extraHandles).toHaveLength(1)
    await Promise.all(next.pending)
    next.services.newTerminal()
    await Promise.all(next.pending)
    expect(boot.extraHandles).toHaveLength(2)
    expect(wm.engine.windowIds).toHaveLength(2)
    expect(wm.engine.focusedId).not.toBe(terminal.id)
    h.lock()
    next.services.newTerminal()
    expect(boot.extraHandles).toHaveLength(2)
    expect(h.mode().toggleOverview()).toBe(false)
    expect(h.failure).not.toHaveBeenCalled()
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
    h.attach()
    const next = h.views[1]!
    await Promise.all(next.pending)
    expect(next.spaces.current().workspaces).toHaveLength(1)
    expect(next.spaces.current().layout).toBe(LayoutMode.Scrolling)
    expect(next.wm.engine.frame.get().windows.size).toBe(1)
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
    services.newTerminal()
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
    follower.services.newTerminal()
    mode.newTerminal()
    expect(h.app.boots[0]!.extraHandles).toHaveLength(1)
    mode.following(undefined)
    expect(follower.signal.aborted).toBe(true)
    expect(mode.consoleInFront()).toBe(true)
    expect(h.page.roots.console.hidden).toBe(false)
    expect(mode.toggleOverview()).toBe(false)
    mode.stopped()
    expect(h.page.roots.main.dataset.theme).toBeUndefined()
  } finally {
    await h.shutdown()
  }
})

test('only the live leader can copy an installed executable from the guest inventory', async () => {
  const h = desktop()
  const { image } = h.app.platform
  const dash = makeUnit(BootFamily.Dash, BootFamily.Dash, '/usr/bin/dash', [], ['/bin/sh'])
  const grep = makeUnit('grep', 'grep', '/usr/bin/grep', [], ['/bin/grep'])
  const broken = makeUnit('cat', 'coreutils', '/usr/bin/cat', [])
  image.units.push(dash.unit, grep.unit, broken.unit)
  image.urls = { dash: dash.url, grep: grep.url, cat: 'data:,short' }
  const writeText = mock(async (_text: string) => {})
  Object.assign(h.page.roots.main.ownerDocument.defaultView!, {
    navigator: { clipboard: { writeText } },
  })
  try {
    using inventory = spyOn(h.app.session, 'listPrograms')
    await h.start()
    const { programs } = h.views[0]!.services
    expect(inventory).not.toHaveBeenCalled()
    const tools = programs!()
    expect(tools).toHaveLength(1)
    expect(tools[0]).toMatchObject({ name: 'dash', aliases: ['/bin/sh'], path: '/usr/bin/dash' })
    await expect(h.app.session.installProgram('cat')).rejects.toThrow()
    await h.app.session.installProgram('grep')
    expect(programs!().map((entry) => entry.name)).toEqual(['dash', 'grep'])
    expect(writeText).not.toHaveBeenCalled()
    inventory.mockReturnValueOnce([])
    expect(await tools[0]!.copyPath()).toBe(false)
    expect(writeText).not.toHaveBeenCalled()
    expect(await tools[0]!.copyPath()).toBe(true)
    expect(writeText.mock.calls).toEqual([['/usr/bin/dash']])
    expect(h.app.boots[0]!.extraHandles).toHaveLength(1)
    expect(h.app.boots[0]!.extraHandles[0]!.writes).toEqual([])
    writeText.mockRejectedValueOnce(new Error('denied'))
    await expect(tools[0]!.copyPath()).rejects.toThrow('Could not copy the executable path.')
    h.lock()
    expect(await tools[0]!.copyPath()).toBe(false)
    h.lock(false)
    const pending = Promise.withResolvers<void>()
    writeText.mockImplementationOnce(() => pending.promise)
    const copying = tools[0]!.copyPath()
    h.mode().following({ extras: [] })
    pending.resolve()
    expect(await copying).toBe(false)
    expect(h.views[1]!.services.programs).toBeUndefined()
    expect(programs!()).toEqual([])
    expect(await tools[0]!.copyPath()).toBe(false)
    expect(writeText).toHaveBeenCalledTimes(3)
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
    h.attach()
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
    expect(h.host.controller().snapshot().overviewOpen).toBe(true)
    h.view.dispose()
    cards.choose(CardLook.Overlap)
    h.attach()
    await Promise.all(h.views[1]!.pending)
    expect(h.views[1]!.services.cards.current()).toBe(CardLook.SideBySide)
    expect(h.onCardLookChange.mock.calls).toEqual([[CardLook.SideBySide]])
  } finally {
    await h.shutdown()
  }
})
