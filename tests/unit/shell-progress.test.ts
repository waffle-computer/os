import { expect, test } from 'bun:test'
import { HostClipboard } from '../../src/compositor/clipboard/host'
import { InputLine } from '../../src/compositor/input-line'
import { WorkerInType, WorkerOutType } from '../../src/compositor/worker-protocol'
import type { MirrorSet } from '../../src/session/session'
import { Phase } from '../../src/session/state'
import type { ConsoleBuilder, DesktopModel, LauncherBuilder, TopBarBuilder } from '../../src/ui'
import { ShellReadiness } from '../../src/session/shell-startup'
import { Answer, ConfirmBar, type Prompt } from '../../src/ui/confirm-bar'
import { defaultParts } from '../../src/ui/defaults'
import { LiveConfirm, NOTICE, Recovery } from '../../src/ui/recovery'
import { StatusLine } from '../../src/ui/status'
import { ConsoleUi } from '../../src/ui/shell/console-mode'
import { DesktopUi } from '../../src/ui/shell/desktop-mode'
import { LauncherCommand, LauncherItem } from '../../src/ui/shell/launcher'
import { TopBarAction } from '../../src/ui/shell/top-bar'
import type { ShellUiContext } from '../../src/ui/shell/ui'
import type { ShellWm } from '../../src/ui/shell/wm'
import type { Terminals } from '../../src/ui/terminals'
import {
  DismissReason,
  ShellMode,
  WmCommandKind,
  type CardLookValue,
  type LayerEntry,
  type ShellModeValue,
} from '../../src/wm'
import { type FakeElement, FakeEvent } from './wm/fake-dom'
import { addTerminal, addWayland, createViews, MOBILE_VIEWPORT } from './wm/harness'

const STARTING = 'Starting shell…'

/** A mode's `ShellUiContext`, with a Terminal 1 that opens when the test says so. */
function context(shell: ShellModeValue, phone = false) {
  const h = createViews({ shell, ...(phone ? { viewport: MOBILE_VIEWPORT } : {}) })
  const main = h.doc.createElement('main')
  const console = h.doc.createElement('div')
  const consoleInput = h.doc.createElement('textarea')
  console.append(consoleInput)
  h.root.append(console)
  const touchKeys = h.doc.createElement('div')
  h.doc.body.append(main, touchKeys)
  const opening = Promise.withResolvers<string | null>()
  const calls: string[] = []
  const terminals = {
    focusStage: () => consoleInput.focus(),
    first: {},
    canFocus: () => !h.doc.activeElement || console.contains(h.doc.activeElement),
    restoreMirrorFocus: () => {},
    useConsole: () => calls.push('console'),
    openFirst: () => {
      calls.push('open')
      return opening.promise
    },
  }
  const wm = {
    engine: h.engine,
    views: h.views,
    keys: h.views.keys(h.doc as unknown as Document)!,
    toggleOverview: () => h.views.toggleOverview(),
    setCardLook: (look: CardLookValue) => h.views.setCardLook(look),
    isOpen: (id: string) => h.engine.layers.some((layer) => layer.id === id),
    openLayer: (layer: LayerEntry) => h.engine.run([{ kind: WmCommandKind.OpenLayer, layer }]),
    closeLayer: (id: string) =>
      h.engine.run([{ kind: WmCommandKind.DismissLayer, id, reason: DismissReason.Owner }]),
  }
  const ctx: ShellUiContext = {
    active: () => true,
    parts: defaultParts,
    fail: (error) => {
      throw error
    },
    main: main as unknown as HTMLElement,
    stage: h.root as unknown as HTMLElement,
    console: console as unknown as HTMLElement,
    touchKeys: touchKeys as unknown as HTMLElement,
    wm: wm as unknown as ShellWm,
    terminals: terminals as unknown as Terminals,
    waylandTransfers: { choice: () => undefined },
    bar: new ConfirmBar({ open: () => {}, close: () => {} }),
    signal: h.abort.signal,
    session: () => undefined,
    setTerminalAppearance() {},
    restoreFocus() {},
    newTerminal: () => {
      calls.push('new')
      return Promise.resolve(null)
    },
    confirmClipboard: () => calls.push('copy'),
    discardClipboard: () => calls.push('discard'),
    power: (mode) => calls.push(mode),
  }
  return { h, main, console, touchKeys, consoleInput, ctx, opening, calls }
}

const byClass = (root: FakeElement, name: string) =>
  root.findFirst((el) => el.classList.contains(name))!
const byAction = (root: FakeElement, action: string) =>
  root.findFirst((el) => el.dataset.action === action)!

/** Lets the mode react to a promise the test settled. */
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

test('Desktop puts Terminal 1 in front at once, with its progress in place of its name', async () => {
  const { h, main, console, ctx, opening } = context(ShellMode.Desktop)
  const ui = new DesktopUi(ctx)
  const title = byClass(main, 'wos-top-title')
  ui.status(STARTING)
  // Terminal 1's window is added as the boot asks for it. The stage gives it the keyboard first.
  const before: boolean[] = []
  Object.assign(ctx.terminals, {
    openFirst: () => {
      before.push(ui.consoleInFront(), console.hidden)
      return opening.promise
    },
  })
  ui.booted(() => void ctx.terminals.openFirst())
  expect(before).toEqual([false, false])
  h.mount(addTerminal('terminal-1', { title: 'Terminal 1', focus: true }))
  expect(console.hidden).toBe(true)
  expect(byAction(main, TopBarAction.NewTerminal)).toMatchObject({ disabled: false })
  expect(byClass(h.root, 'wos-desktop-hint').hidden).toBe(true)
  // The window is up, but its shell is not: the bar says so.
  expect(title.textContent).toBe(STARTING)
  // An app in front of it keeps its own name.
  h.mount(addWayland('wayland-1', { width: 320, height: 200 }, { title: 'Clock', focus: true }))
  expect(title.textContent).toBe('Clock')
  h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'wayland-1' }])
  expect(title.textContent).toBe(STARTING)

  opening.resolve('terminal-1')
  await settled()
  expect(ui.consoleInFront()).toBe(false)
  ui.shellChanged(ShellReadiness.Ready)
  expect(title.textContent).toBe('Terminal 1')
  const press = new FakeEvent('mousedown')
  title.dispatchEvent(press)
  expect(press.defaultPrevented).toBe(true)
  // "Ready" and later notes go to the status line; the bar follows the windows from here on.
  ui.status('Ready · /home/user · OPFS')
  expect(title.textContent).toBe('Terminal 1')
})

test('a phone shows progress in the app pill, which stays usable', async () => {
  const { h, main, ctx, opening } = context(ShellMode.Desktop, true)
  const ui = new DesktopUi(ctx)
  ui.status(STARTING)
  ui.booted(() => void ctx.terminals.openFirst())
  h.mount(addTerminal('terminal-1', { title: 'Terminal 1', focus: true }))
  opening.resolve('terminal-1')
  await settled()
  const pill = byAction(main, TopBarAction.Overview)
  const name = byClass(pill, 'wos-top-app-title')
  expect(pill.hidden).toBe(false)
  expect(name.textContent).toBe(STARTING)
  // A shell that never gets to a prompt must not lock the user out of the other windows.
  pill.click()
  expect(h.engine.layers).toHaveLength(1)
  pill.click()
  ui.shellChanged(ShellReadiness.Ready)
  expect(name.textContent).toBe('Terminal 1')
})

test('when no terminal opens, the empty desktop says so and a later one shows progress', () => {
  const { h, main, console, ctx } = context(ShellMode.Desktop)
  const ui = new DesktopUi(ctx)
  const title = byClass(main, 'wos-top-title')
  ui.status(STARTING)
  ui.booted(() => void ctx.terminals.openFirst())
  ui.shellChanged(ShellReadiness.Ended)
  ui.status('Shell ended')
  expect(title.textContent).toBe('')
  expect(console.hidden).toBe(true)
  const hint = byClass(h.root, 'wos-desktop-hint')
  expect(hint.hidden).toBe(false)
  expect(hint.querySelector('p')!.textContent).toBe('Shell ended')
  expect(byAction(main, TopBarAction.NewTerminal)).toMatchObject({ disabled: false })

  ui.shellChanged(ShellReadiness.Starting)
  ui.status(STARTING)
  expect(title.textContent).toBe(STARTING)
})

test('a boot that stops while Terminal 1 opens brings the system messages back to the stage', () => {
  const { main, console, ctx } = context(ShellMode.Desktop)
  const ui = new DesktopUi(ctx)
  ui.booted(() => void ctx.terminals.openFirst())
  ui.stopped()
  ui.status('System halted.')
  expect(console.hidden).toBe(false)
  expect(byClass(main, 'wos-top-title').textContent).toBe('System halted.')
})

test('closing the launcher during a boot gives the keyboard back to the stage', () => {
  const { h, main, consoleInput, ctx } = context(ShellMode.Desktop)
  const ui = new DesktopUi(ctx)
  consoleInput.focus()
  const launcher = byAction(main, TopBarAction.Launcher)
  launcher.click()
  expect(h.doc.activeElement).not.toBe(consoleInput)
  launcher.click()
  expect(h.doc.activeElement).toBe(consoleInput)
  expect(ui.consoleInFront()).toBe(true)
})

test('in Console mode the console is the first shell', () => {
  const { h, consoleInput, ctx, calls } = context(ShellMode.Console)
  new ConsoleUi(ctx).booted(() => ctx.terminals.useConsole())
  expect(calls).toEqual(['console'])
  expect(h.doc.activeElement).toBe(consoleInput)
})

test('Desktop resumes a live shell with its readiness and leaves host focus alone', () => {
  const { h, main, console, ctx, calls } = context(ShellMode.Desktop, true)
  const outside = h.doc.createElement('input')
  const sibling = h.doc.createElement('div')
  main.append(sibling)
  const first = new AbortController()
  const ui = new DesktopUi({ ...ctx, signal: first.signal })
  ui.booted(() => void ctx.terminals.openFirst())
  h.mount(addTerminal('terminal-1', { title: 'Terminal 1', focus: true }))
  byAction(main, TopBarAction.Launcher).click()
  const oldLauncher = h.engine.layers[0]!
  const menuItem = main.findFirst((el) => el.dataset.item === LauncherItem.Reboot)!
  const newTerminal = byAction(main, TopBarAction.NewTerminal)
  const hint = byClass(h.root, 'wos-desktop-hint').querySelector('button')!
  h.doc.body.append(outside)
  outside.focus()
  first.abort()
  expect(h.doc.activeElement).toBe(outside)
  expect(h.engine.layers).toHaveLength(0)
  expect(h.views.keymap.label(LauncherCommand.Next)).toBeNull()
  expect(main.children).toHaveLength(1)
  expect(main.children[0]).toBe(sibling)
  expect(main.dataset.formFactor).toBeUndefined()
  expect(h.root.contains(console)).toBe(true)
  expect(console.hidden).toBe(false)
  expect(h.root.contains(hint)).toBe(false)

  const second = new AbortController()
  const starting = new DesktopUi({
    ...ctx,
    signal: second.signal,
    readiness: ShellReadiness.Starting,
  })
  starting.status(STARTING)
  expect(byClass(main, 'wos-top-app-title').textContent).toBe(STARTING)
  second.abort()
  const resumed = new DesktopUi({ ...ctx, readiness: ShellReadiness.Ready, status: STARTING })
  expect(byClass(main, 'wos-top-app-title').textContent).toBe('Terminal 1')
  expect(byAction(main, TopBarAction.NewTerminal)).toMatchObject({ disabled: false })
  expect(console.hidden).toBe(true)
  expect(resumed.consoleInFront()).toBe(false)
  expect(h.doc.activeElement).toBe(outside)

  expect(resumed.layerDismissed(oldLauncher)).toBe(false)
  menuItem.click()
  newTerminal.click()
  hint.click()
  ui.newTerminal()
  ui.stopped()
  ui.booted(() => void ctx.terminals.openFirst())
  expect(resumed.consoleInFront()).toBe(false)
  expect(console.hidden).toBe(true)
  expect(calls).toEqual(['open'])
  h.abort.abort()
})

test('resuming an empty Desktop offers a new terminal without opening one', () => {
  const { h, ctx, main, calls } = context(ShellMode.Desktop)
  const ui = new DesktopUi({ ...ctx, readiness: ShellReadiness.Ended })
  ui.status('Shell ended')
  const hint = byClass(h.root, 'wos-desktop-hint')
  expect(hint.hidden).toBe(false)
  expect(byClass(main, 'wos-top-title').textContent).toBe('')
  expect(calls).toEqual([])
  hint.querySelector('button')!.click()
  expect(calls).toEqual(['new'])
  h.abort.abort()
})

const conditionalLauncher: LauncherBuilder = ({ slot, bind }) => {
  const button = slot.ownerDocument.createElement('button')
  button.textContent = 'Open shell'
  let release: (() => void) | undefined
  return {
    update({ launcherOpen }) {
      if (launcherOpen && !release) {
        slot.append(button)
        release = bind.newTerminal(button)
      }
      if (launcherOpen) return
      release?.()
      release = undefined
      button.remove()
    },
    dispose: () => button.remove(),
  }
}

for (const retire of [false, true]) {
  test(`conditional launcher keeps a choice only while the view survives closure (retire ${retire})`, () => {
    const { h, main, ctx, calls } = context(ShellMode.Desktop)
    const view = new AbortController()
    new DesktopUi({
      ...ctx,
      signal: view.signal,
      readiness: ShellReadiness.Ready,
      parts: { ...ctx.parts, launcher: conditionalLauncher },
    })
    h.mount(addTerminal('terminal-1', { focus: true }))
    byAction(main, TopBarAction.Launcher).click()
    const button = main.findFirst((el) => el.textContent === 'Open shell')!
    if (retire) h.onEffect = () => view.abort()
    button.click()
    expect(h.engine.layers).toHaveLength(0)
    expect(button.isConnected).toBe(false)
    button.click()
    expect(calls).toEqual(retire ? [] : ['new'])
    view.abort()
    h.abort.abort()
  })
}

test('aborting as the launcher gives focus back cancels the chosen action', () => {
  const { h, main, ctx, calls } = context(ShellMode.Desktop)
  const view = new AbortController()
  new DesktopUi({ ...ctx, signal: view.signal, readiness: ShellReadiness.Ready })
  h.mount(addTerminal('terminal-1', { focus: true }))
  byAction(main, TopBarAction.Launcher).click()
  h.onEffect = () => view.abort()
  main.findFirst((el) => el.dataset.item === LauncherItem.PowerOff)!.click()
  expect(view.signal.aborted).toBe(true)
  expect(calls).toEqual([])
  expect(h.engine.layers).toHaveLength(0)
  h.abort.abort()
})

function watchPrompt({ bar, signal }: ShellUiContext) {
  let current: Prompt | null = null
  bar.attach(
    () => ({
      update(prompt) {
        current = prompt
      },
      dispose() {
        current = null
      },
    }),
    signal,
  )
  return () => current
}

test('Console resumes without a second input handoff, or stale clipboard action', () => {
  const { h, ctx, calls } = context(ShellMode.Console)
  const outside = h.doc.createElement('input')
  h.doc.body.append(outside)
  outside.focus()
  const first = new AbortController()
  const shown = watchPrompt(ctx)
  const ui = new ConsoleUi({ ...ctx, signal: first.signal })
  ui.booted(() => ctx.terminals.useConsole())
  ui.setPendingClipboard(true)
  const copy = shown()!.actions[0]!
  first.abort()
  expect(shown()).toBeNull()
  new ConsoleUi({ ...ctx, readiness: ShellReadiness.Ready, pendingClipboard: true })
  copy.onClick()
  ui.setPendingClipboard(false)
  ui.focusCleared()
  ui.booted(() => ctx.terminals.useConsole())
  expect(h.doc.activeElement).toBe(outside)
  expect(calls).toEqual(['console'])
  shown()!.actions[0]!.onClick()
  expect(calls).toEqual(['console', 'copy'])
  h.abort.abort()
})

const denyClipboard = () => Promise.reject(new DOMException('Requires a click', 'NotAllowedError'))

/** Deliver the worker's selection to Console and require a second browser write with consent. */
function consoleNotices(write?: () => Promise<void>) {
  const { ctx, h } = context(ShellMode.Console)
  const status = new StatusLine()
  const shown = watchPrompt(ctx)
  const saves: number[] = []
  const session = {
    state: { phase: Phase.Ready, bootId: 1 },
    async saveAndReload(bootId: number) {
      saves.push(bootId)
    },
  }
  const recovery = new Recovery(ctx.bar, status, {
    isCurrent: (state) => state === session.state,
    reload() {},
    reopen() {},
    eraseWorkspace() {},
    startFresh() {},
    async settleFailedReset() {},
    report: (message) => ctx.fail(new Error(message)),
  })
  const input = new InputLine((message) => {
    if (message.type !== WorkerInType.ReadSelection) throw new Error('Unexpected message')
    clipboard.receive({
      type: WorkerOutType.SelectionReadResult,
      requestId: message.requestId,
      ok: true,
      text: 'selection',
    })
  })
  const writes: string[] = []
  let copying: Promise<unknown> | undefined
  const confirm = async (text: string) => {
    writes.push(text)
    await write?.()
  }
  const ui = new ConsoleUi({
    ...ctx,
    readiness: ShellReadiness.Ready,
    confirmClipboard: () => {
      copying = clipboard.confirm(confirm)
    },
    discardClipboard: () => clipboard.discard(),
  })
  const clipboard = new HostClipboard(
    input,
    (message) => status.announce(message),
    (pending) => ui.setPendingClipboard(pending),
  )
  return {
    bar: ctx.bar,
    clipboard,
    deny: () => clipboard.export(denyClipboard),
    recovery,
    session,
    saves,
    writes,
    shown,
    copied: () => copying,
    [Symbol.dispose]() {
      h.abort.abort()
      clipboard.cancel()
    },
  }
}

test('dismissing a terminal error restores the pending Console copy before an update', async () => {
  using app = consoleNotices()
  expect(await app.deny()).toMatchObject({ denied: true })
  const original = app.shown()!.actions[0]!
  app.recovery.notice('Input queue full')
  app.recovery.offer(app.session, 'Updated')
  expect(app.shown()?.id).toBe(NOTICE)
  app.shown()!.actions[0]!.onClick()
  expect(app.clipboard.hasPending).toBe(true)
  expect(app.shown()?.id).toBe(LiveConfirm.Clipboard)
  original.onClick()
  expect(app.writes).toEqual([])
  app.shown()!.actions[0]!.onClick()
  await app.copied()
  expect(app.writes).toEqual(['selection'])
  expect(app.clipboard.hasPending).toBe(false)
  expect(app.shown()?.actions[1]?.label).toBe('Save and reload')
})

test('completing a Console copy restores the terminal error, then Save and reload', async () => {
  using app = consoleNotices()
  app.recovery.notice('Output failed')
  expect(await app.deny()).toMatchObject({ denied: true })
  expect(app.shown()?.actions[0]?.label).toBe('Copy to clipboard')
  app.shown()!.actions[0]!.onClick()
  await app.copied()
  expect(app.clipboard.hasPending).toBe(false)
  app.recovery.offer(app.session, 'Updated')
  expect(app.shown()?.title).toBe('Output failed')
  app.shown()!.actions[0]!.onClick()
  const save = app.shown()!.actions[1]!
  expect(save.label).toBe('Save and reload')
  save.onClick()
  expect(app.saves).toEqual([app.session.state.bootId])
})

test('withdrawn and retired Console actions stay gone when a covering notice closes', async () => {
  using app = consoleNotices()
  app.recovery.offer(app.session, 'Updated')
  await app.deny()
  const copy = app.shown()!.actions[0]!
  app.recovery.notice('Shell download failed', { untilShell: true })
  app.clipboard.cancel()
  app.recovery.shellStarted()
  expect(app.shown()?.actions[1]?.label).toBe('Save and reload')

  await app.deny()
  app.recovery.notice('Terminal unavailable')
  app.bar.cancelAll()
  copy.onClick()
  expect(app.writes).toEqual([])
  expect(app.shown()).toBeNull()
})

test('Console can discard a second clipboard denial and return to a waiting update', async () => {
  using app = consoleNotices(denyClipboard)
  app.recovery.offer(app.session, 'Updated')
  expect(await app.deny()).toMatchObject({ denied: true })
  const prompt = app.shown()!
  prompt.actions[0]!.onClick()
  expect(await app.copied()).toMatchObject({ ok: false, denied: true })
  expect(app.clipboard.hasPending).toBe(true)
  const cancel = app.shown()!.actions.find(({ id }) => id === Answer.Cancel)
  expect(cancel?.label).toBe('Cancel')
  cancel!.onClick()
  expect(app.clipboard.hasPending).toBe(false)
  expect(app.shown()?.actions[1]?.label).toBe('Save and reload')
  expect((await app.clipboard.confirm(denyClipboard)).ok).toBe(false)
  expect(await app.deny()).toMatchObject({ denied: true })
  cancel!.onClick()
  prompt.actions[0]!.onClick()
  expect(app.clipboard.hasPending).toBe(true)
  expect(app.shown()?.id).toBe(LiveConfirm.Clipboard)
  expect(app.writes).toEqual(['selection'])
})

test('an old browser write cannot clear a new Console copy of the same text', async () => {
  const pending = Promise.withResolvers<void>()
  using app = consoleNotices(() => pending.promise)
  await app.deny()
  app.shown()!.actions[0]!.onClick()
  await app.deny()
  pending.resolve()
  expect(await app.copied()).toMatchObject({ ok: false })
  expect(app.clipboard.hasPending).toBe(true)
  expect(app.shown()?.id).toBe(LiveConfirm.Clipboard)
  expect(app.writes).toEqual(['selection'])
})

test('desktop refs expire individually and require current availability and consent', () => {
  const { ctx, h, calls } = context(ShellMode.Desktop)
  const control = ctx.main.ownerDocument.createElement('button')
  const outside = ctx.main.ownerDocument.createElement('button')
  let refs!: Parameters<TopBarBuilder>[0]['bind']
  let release!: () => void
  const updates: DesktopModel[] = []
  const topBar: TopBarBuilder = ({ bind, slot }) => {
    slot.append(control)
    refs = bind
    release = bind.newTerminal(control)
    return { update: (model) => updates.push(model), dispose: () => control.remove() }
  }
  const ui = new DesktopUi({ ...ctx, parts: { ...defaultParts, topBar } })
  expect(() => refs.newTerminal(outside)).toThrow()
  expect(() => refs.toggleLauncher(control)).toThrow()
  expect(control.disabled).toBe(true)
  control.disabled = false
  control.click()
  expect(calls).toEqual([])
  ui.booted(() => void ctx.terminals.openFirst())
  control.click()
  release()
  const remove = refs.confirmClipboard(control)
  release()
  control.click()
  expect(calls).toEqual(['open', 'new'])
  ui.setPendingClipboard(true)
  expect(updates.at(-1)?.pendingClipboard).toBe(true)
  control.click()
  ui.setPendingClipboard(false)
  control.click()
  ui.setPendingClipboard(true)
  remove()
  control.click()
  expect(calls).toEqual(['open', 'new', 'copy'])
  const unregister = refs.toggleLauncher(control)
  const press = () =>
    (control as unknown as FakeElement).dispatchEvent(new FakeEvent('pointerdown'))
  control.click()
  press()
  expect(h.engine.layers).toHaveLength(1)
  unregister()
  press()
  expect(h.engine.layers).toHaveLength(0)
  h.abort.abort()
  expect(() => refs.newTerminal(control)).toThrow()
})

test('retiring during the first live update still admits Terminal 1 once and stops delivery', () => {
  const { ctx, h, calls } = context(ShellMode.Desktop)
  const view = new AbortController()
  const events: string[] = []
  const topBar: TopBarBuilder = () => ({
    update(model) {
      events.push(model.status)
      if (model.live) view.abort()
    },
    dispose() {
      events.push('disposed')
    },
  })
  const ui = new DesktopUi({
    ...ctx,
    signal: view.signal,
    parts: { ...defaultParts, topBar },
    status: STARTING,
  })
  const admit = () => void ctx.terminals.openFirst()
  ui.booted(admit)
  ui.booted(admit)
  ui.status('stale')
  h.mount(addTerminal('terminal-1', { focus: true }))
  expect(events).toEqual([STARTING, STARTING, 'disposed'])
  expect(calls).toEqual(['open'])
  expect(h.views.keymap.label(LauncherCommand.Next)).toBeNull()
  h.abort.abort()
})

test('the stock Console needs no control slot beside the stage and subscribes no frame listener', () => {
  const { h, ctx, main } = context(ShellMode.Console)
  let subscriptions = 0
  const origSubscribe = h.engine.frame.subscribe.bind(h.engine.frame)
  h.engine.frame.subscribe = ((listener, signal) => {
    subscriptions++
    return origSubscribe(listener, signal)
  }) as typeof h.engine.frame.subscribe
  const ui = new ConsoleUi(ctx)
  ui.booted(() => {})
  ui.status(STARTING)
  expect(main.children).toHaveLength(0)
  expect(subscriptions).toBe(0)
  h.abort.abort()
})

test('startup progress updates the title without rewriting unchanged layout choices', () => {
  const { h, main, ctx } = context(ShellMode.Desktop)
  const ui = new DesktopUi(ctx)
  byAction(main, TopBarAction.Launcher).click()
  const layout = byAction(main, TopBarAction.Layout)
  const item = main.findFirst((el) => el.dataset.item === LauncherItem.Layout)!
  const writes: string[] = []
  for (const button of [layout, item]) {
    const set = button.setAttribute.bind(button)
    button.setAttribute = (name, value) => {
      writes.push(name)
      set(name, value)
    }
  }
  ui.status(STARTING)
  expect(byClass(main, 'wos-top-title').textContent).toBe(STARTING)
  expect(writes).toEqual([])
  h.abort.abort()
})

const consoleOnly: MirrorSet = {
  console: { readiness: ShellReadiness.Ready, ready: Promise.resolve(ShellReadiness.Ready) },
  extras: [],
}

/** What Desktop mode gets: every followed shell is a window. */
const windowsOnly: MirrorSet = { extras: [] }

test('Desktop keeps host actions disabled while following and leaves an outside field alone', () => {
  const { h, main, console, ctx, calls } = context(ShellMode.Desktop)
  const ui = new DesktopUi(ctx)
  const outside = h.doc.createElement('textarea')
  h.doc.body.append(outside)
  outside.focus()
  ui.following(windowsOnly)
  expect(console.hidden).toBe(true)
  expect(h.doc.activeElement).toBe(outside)
  expect(byClass(h.root, 'wos-desktop-hint').hidden).toBe(true)
  const newTerminal = byAction(main, TopBarAction.NewTerminal)
  expect(newTerminal).toMatchObject({ disabled: true })
  newTerminal.click()
  ui.newTerminal()
  byClass(h.root, 'wos-btn').click()
  byAction(main, TopBarAction.Launcher).click()
  for (const id of [LauncherItem.NewTerminal, LauncherItem.PowerOff, LauncherItem.Reboot]) {
    const item = main.findFirst((el) => el.dataset.item === id)!
    expect(item).toMatchObject({ disabled: true })
    item.click()
  }
  expect(calls).toEqual([])
  ui.following(undefined)
  expect(console.hidden).toBe(false)
  ui.stopped()
  ui.booted(() => {})
  expect(newTerminal).toMatchObject({ disabled: false })
  h.abort.abort()
})

test('Next terminal uses the kiosk cycle and disappears when only one copy remains', () => {
  const { ctx, touchKeys, h, calls } = context(ShellMode.Console)
  const ui = new ConsoleUi(ctx)
  const offer = { id: 'one', title: 'Terminal 1', open: () => null, close: () => {} }
  h.mount(addTerminal('first', { focus: false }))
  ui.following({ ...consoleOnly, extras: [offer] })
  const next = touchKeys.findFirst((item) => item.textContent === 'Next terminal')!
  expect(next.hidden).toBe(false)
  expect(h.engine.frame.get().consoleFocused).toBe(true)
  next.click()
  expect(h.engine.focusedId).toBe('first')
  next.click()
  expect(h.engine.frame.get().consoleFocused).toBe(true)
  ui.following(consoleOnly)
  expect(next.hidden).toBe(true)
  ui.newTerminal()
  expect(calls).toEqual([])
  h.abort.abort()
  expect(next.isConnected).toBe(false)
})

test('a custom desktop receives the current grant on mount and cannot create local shells', () => {
  const { ctx, h, calls } = context(ShellMode.Desktop)
  const models: DesktopModel[] = []
  const button = ctx.main.ownerDocument.createElement('button')
  const copy = ctx.main.ownerDocument.createElement('button')
  const topBar: TopBarBuilder = ({ slot, bind, model }) => {
    models.push(model)
    slot.append(button, copy)
    bind.newTerminal(button)
    bind.confirmClipboard(copy)
    return { update: (next) => models.push(next), dispose: () => slot.replaceChildren() }
  }
  const ui = new DesktopUi({
    ...ctx,
    following: { mirrors: windowsOnly },
    pendingClipboard: true,
    readiness: ShellReadiness.Ready,
    parts: { ...ctx.parts, topBar },
  })
  expect(models[0]).toMatchObject({
    live: true,
    following: true,
    empty: false,
    pendingClipboard: false,
  })
  ui.following(windowsOnly)
  ui.setPendingClipboard(true)
  expect(button.disabled).toBe(true)
  expect(copy.disabled).toBe(true)
  button.disabled = false
  copy.disabled = false
  button.click()
  copy.click()
  ui.following(undefined)
  expect(models.at(-1)).toMatchObject({ following: true, live: false })
  expect(calls).toEqual([])
  h.abort.abort()
})

test('withdrawing terminal admission updates the desktop before the next window change', () => {
  const { ctx, main, h, calls } = context(ShellMode.Desktop)
  const ui = new DesktopUi({ ...ctx, readiness: ShellReadiness.Ready })
  const button = byAction(main, TopBarAction.NewTerminal)
  const hint = byClass(h.root, 'wos-desktop-hint')
  byAction(main, TopBarAction.Launcher).click()
  const item = main.findFirst((el) => el.dataset.item === LauncherItem.NewTerminal)!
  h.views.setNewTerminalAvailable(false)
  expect(button).toMatchObject({ disabled: true })
  expect(item).toMatchObject({ disabled: true })
  expect(hint.hidden).toBe(true)
  button.click()
  item.click()
  ui.newTerminal()
  expect(calls).toEqual([])
  h.views.setNewTerminalAvailable(true)
  item.click()
  expect(calls).toEqual(['new'])
  h.abort.abort()
})

test('a custom Console switch follows the group and retires with its presentation', () => {
  const { ctx, touchKeys, h } = context(ShellMode.Console)
  const view = new AbortController()
  const next = ctx.main.ownerDocument.createElement('button')
  const offer = { id: 'one', title: 'Terminal 1', open: () => null, close: () => {} }
  const mirrors = { ...consoleOnly, extras: [offer] }
  h.mount(addTerminal('first', { focus: false }))
  const consoleMode: ConsoleBuilder = ({ slot, bind, model }) => {
    expect(model.canCycle).toBe(true)
    slot.append(next)
    bind.nextTerminal(next)
    return { update() {}, dispose: () => next.remove() }
  }
  const ui = new ConsoleUi({
    ...ctx,
    signal: view.signal,
    following: { mirrors },
    parts: { ...ctx.parts, consoleMode },
  })
  ui.following(mirrors)
  expect(touchKeys.children).toHaveLength(0)
  next.click()
  expect(h.engine.focusedId).toBe('first')
  ui.following(consoleOnly)
  expect(next.disabled).toBe(true)
  next.disabled = false
  next.click()
  expect(h.engine.focusedId).toBe('first')
  ui.following(mirrors)
  view.abort()
  next.click()
  expect(h.engine.focusedId).toBe('first')
  h.abort.abort()
})

test('DesktopUi routes lazy launcher mount failure through ctx.fail and recovers on replacement', () => {
  const { ctx, main, h } = context(ShellMode.Desktop)
  const first = new AbortController()
  const failures: unknown[] = []
  const broken = new Error('Broken launcher')
  const failingLauncher: LauncherBuilder = () => {
    throw broken
  }
  new DesktopUi({
    ...ctx,
    signal: first.signal,
    parts: { ...ctx.parts, launcher: failingLauncher },
    fail(error) {
      failures.push(error)
      first.abort()
    },
  })
  byAction(main, TopBarAction.Launcher).click()
  expect(failures).toEqual([broken])
  expect(h.engine.layers).toHaveLength(0)
  expect(h.views.keymap.label(LauncherCommand.Next)).toBeNull()
  expect(main.children).toHaveLength(0)

  const second = new AbortController()
  new DesktopUi({ ...ctx, signal: second.signal, readiness: ShellReadiness.Ready })
  byAction(main, TopBarAction.Launcher).click()
  expect(h.engine.layers).toHaveLength(1)
  expect(h.doc.activeElement?.dataset.item).toBe(LauncherItem.NewTerminal)
  second.abort()
  h.abort.abort()
})
