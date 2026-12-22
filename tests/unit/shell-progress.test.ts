import { expect, test } from 'bun:test'
import type { MirrorSet } from '../../src/session/session'
import type { ConsoleBuilder, DesktopModel, LauncherBuilder, TopBarBuilder } from '../../src/ui'
import { ShellReadiness } from '../../src/session/shell-startup'
import type { View } from '../../src/terminal/terminal'
import { ConfirmBar, type Prompt } from '../../src/ui/confirm-bar'
import { defaultParts } from '../../src/ui/defaults'
import { ConsoleUi } from '../../src/ui/shell/console-mode'
import { ConsolePlacement } from '../../src/ui/shell/console-panel'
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
    console: { focus: () => consoleInput.focus() } as unknown as View,
    first: {},
    canFocus: () => !h.doc.activeElement || console.contains(h.doc.activeElement),
    restoreMirrorFocus: () => {},
    useConsole: () => calls.push('console'),
    openFirst: () => {
      calls.push('open')
      return opening.promise
    },
    consoleMoved: () => {},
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
    bar: new ConfirmBar({ open: () => {}, close: () => {} }),
    signal: h.abort.signal,
    newTerminal: () => {
      calls.push('new')
      return Promise.resolve(null)
    },
    confirmClipboard: () => calls.push('copy'),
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
  // Terminal 1's window is added as the boot asks for it, with the console out of view.
  const consoleInFront: boolean[] = []
  Object.assign(ctx.terminals, {
    openFirst: () => {
      consoleInFront.push(ui.consoleInFront())
      return opening.promise
    },
  })
  ui.booted(() => void ctx.terminals.openFirst())
  expect(consoleInFront).toEqual([false])
  h.mount(addTerminal('terminal-1', { title: 'Terminal 1', focus: true }))
  expect(console.dataset.placement).toBe(ConsolePlacement.Panel)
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

test('the touch keys type into an open console, and a press beside it closes it', () => {
  const { h, main, touchKeys, ctx } = context(ShellMode.Desktop, true)
  const ui = new DesktopUi(ctx)
  ui.booted(() => void ctx.terminals.openFirst())
  h.mount(addTerminal('terminal-1', { focus: true }))
  byAction(main, TopBarAction.Overview).click()
  ui.toggleConsole()
  const press = (el: FakeElement) => el.dispatchEvent(new FakeEvent('pointerdown'))
  press(touchKeys)
  expect(ui.consoleInFront()).toBe(true)
  press(h.root)
  expect(ui.consoleInFront()).toBe(false)
  expect(h.engine.layers).toHaveLength(1)
})

const requests: Record<string, (ui: DesktopUi, main: FakeElement) => void> = {
  'the shortcut': (ui) => ui.newTerminal(),
  'the top bar': (_, main) => byAction(main, TopBarAction.NewTerminal).click(),
  'the launcher': (_, main) => {
    byAction(main, TopBarAction.Launcher).click()
    main.findFirst((el) => el.dataset.item === LauncherItem.NewTerminal)!.click()
  },
}
for (const [way, request] of Object.entries(requests)) {
  test(`a terminal asked for with ${way} opens in front of the console panel`, () => {
    const { h, main, console, ctx } = context(ShellMode.Desktop)
    const newTerminal = () => {
      h.mount(addTerminal('terminal-2', { focus: true }))
      return Promise.resolve('terminal-2')
    }
    const ui = new DesktopUi({ ...ctx, newTerminal })
    ui.booted(() => void ctx.terminals.openFirst())
    h.mount(addTerminal('terminal-1', { focus: true }))
    ui.toggleConsole()
    expect(h.engine.focusedId).toBeNull()
    request(ui, main)
    expect(ui.consoleInFront()).toBe(false)
    expect(console.hasAttribute('data-open')).toBe(false)
    expect(h.engine.layers).toHaveLength(0)
    expect(h.engine.focusedId).toBe('terminal-2')
  })
}

test('a click on a window closes the launcher and the console panel under it', () => {
  const { h, main, console, ctx } = context(ShellMode.Desktop)
  const ui = new DesktopUi(ctx)
  ui.booted(() => void ctx.terminals.openFirst())
  h.mount(addTerminal('terminal-1', { focus: true }))
  ui.toggleConsole()
  byAction(main, TopBarAction.Launcher).click()
  expect(h.engine.layers).toHaveLength(2)
  const bar = h.part('terminal-1', 'wos-win-bar')
  bar.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'mouse', button: 0 }))
  expect(h.engine.layers).toHaveLength(0)
  expect(ui.consoleInFront()).toBe(false)
  // The page host passes these on.
  for (const { layer } of h.log.dismissed) ui.layerDismissed(layer)
  expect(console.hasAttribute('data-open')).toBe(false)
  expect(h.engine.focusedId).toBe('terminal-1')
})

test('the console panel stays when nobody asked for a terminal or none can open', () => {
  const { h, ctx, calls } = context(ShellMode.Desktop)
  const ui = new DesktopUi(ctx)
  ui.booted(() => void ctx.terminals.openFirst())
  ui.toggleConsole()
  h.mount(addTerminal('terminal-1', { focus: true }))
  expect(ui.consoleInFront()).toBe(true)
  expect(h.engine.focusedId).toBeNull()
  h.views.setNewTerminalAvailable(false)
  ui.newTerminal()
  expect(ui.consoleInFront()).toBe(true)
  expect(calls).toEqual(['open'])
})

test('when no terminal opens, the console comes in front and a later one shows progress', () => {
  const { h, main, ctx } = context(ShellMode.Desktop)
  const ui = new DesktopUi(ctx)
  const title = byClass(main, 'wos-top-title')
  ui.status(STARTING)
  ui.booted(() => void ctx.terminals.openFirst())
  ui.errorShown()
  ui.shellChanged(ShellReadiness.Ended)
  expect(title.textContent).toBe('')
  expect(ui.consoleInFront()).toBe(true)
  expect(byClass(h.root, 'wos-desktop-hint').hidden).toBe(false)
  expect(byAction(main, TopBarAction.NewTerminal)).toMatchObject({ disabled: false })

  ui.shellChanged(ShellReadiness.Starting)
  ui.status(STARTING)
  expect(title.textContent).toBe(STARTING)
})

test('a boot that stops while Terminal 1 opens leaves the console on the stage', () => {
  const { main, console, ctx } = context(ShellMode.Desktop)
  const ui = new DesktopUi(ctx)
  ui.booted(() => void ctx.terminals.openFirst())
  ui.stopped()
  ui.status('System halted.')
  ui.errorShown()
  expect(console.dataset.placement).toBe(ConsolePlacement.Stage)
  expect(byClass(main, 'wos-top-title').textContent).toBe('System halted.')
})

test('closing the launcher during a boot gives the keyboard back to the console', () => {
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
  ui.toggleConsole()
  const oldPanel = h.engine.layers[0]!
  byAction(main, TopBarAction.Launcher).click()
  expect(h.engine.layers).toHaveLength(2)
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
  expect(console.hasAttribute('data-open')).toBe(false)
  // A hidden console keeps the same geometry until the page closes.
  expect(console.dataset.placement).toBe(ConsolePlacement.Panel)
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
  expect(console.dataset.placement).toBe(ConsolePlacement.Panel)
  expect(resumed.consoleInFront()).toBe(false)
  expect(h.doc.activeElement).toBe(outside)

  resumed.toggleConsole()
  resumed.layerDismissed(oldPanel)
  menuItem.click()
  newTerminal.click()
  hint.click()
  ui.newTerminal()
  ui.toggleConsole()
  ui.stopped()
  ui.booted(() => void ctx.terminals.openFirst())
  expect(resumed.consoleInFront()).toBe(true)
  expect(console.hasAttribute('data-open')).toBe(true)
  expect(console.dataset.placement).toBe(ConsolePlacement.Panel)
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

test('a panel aborted from the first focus flush never grabs focus or repaints', () => {
  const { h, console, ctx } = context(ShellMode.Desktop)
  h.mount(addTerminal('terminal-1', { focus: true }))
  const view = new AbortController()
  const ui = new DesktopUi({ ...ctx, signal: view.signal, readiness: ShellReadiness.Ready })
  const outside = h.doc.createElement('button')
  h.doc.body.append(outside)
  outside.focus()
  h.engine.frame.subscribe(() => view.abort(), view.signal)
  ui.toggleConsole()
  expect(view.signal.aborted).toBe(true)
  expect(h.doc.activeElement).toBe(outside)
  expect(console.hasAttribute('data-open')).toBe(false)
  expect(h.engine.layers).toHaveLength(0)
  h.abort.abort()
})

test('Console resumes without a second input handoff, or stale clipboard action', () => {
  const { h, ctx, console, calls } = context(ShellMode.Console)
  const outside = h.doc.createElement('input')
  h.doc.body.append(outside)
  outside.focus()
  const first = new AbortController()
  const prompts: (Prompt | null)[] = []
  ctx.bar.attach(
    () => ({ update: (prompt) => prompts.push(prompt), dispose: () => {} }),
    ctx.signal,
  )
  const ui = new ConsoleUi({ ...ctx, signal: first.signal })
  ui.booted(() => ctx.terminals.useConsole())
  ui.setPendingClipboard(true)
  const copy = prompts.at(-1)!.actions[0]!
  first.abort()
  expect(prompts.at(-1)).toBeNull()
  new ConsoleUi({ ...ctx, readiness: ShellReadiness.Ready, pendingClipboard: true })
  copy.onClick()
  ui.setPendingClipboard(false)
  ui.focusCleared()
  ui.booted(() => ctx.terminals.useConsole())
  expect(h.doc.activeElement).toBe(outside)
  expect(console.dataset.placement).toBe(ConsolePlacement.Stage)
  expect(calls).toEqual(['console'])
  prompts.at(-1)!.actions[0]!.onClick()
  expect(calls).toEqual(['console', 'copy'])
  h.abort.abort()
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
  expect(() => refs.toggleConsole(outside)).toThrow()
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

test('the stock console panel leaves its terminal as the sole child', () => {
  const { h, ctx, console, consoleInput } = context(ShellMode.Desktop)
  const ui = new DesktopUi(ctx)
  ui.booted(() => {})
  ui.toggleConsole()
  expect(console.children).toHaveLength(1)
  expect(console.children[0]).toBe(consoleInput)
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

test('Desktop keeps host actions disabled while following and leaves an outside field alone', () => {
  const { h, main, ctx, calls } = context(ShellMode.Desktop)
  const ui = new DesktopUi(ctx)
  const outside = h.doc.createElement('textarea')
  h.doc.body.append(outside)
  outside.focus()
  ui.following(consoleOnly)
  expect(ui.consoleInFront()).toBe(true)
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
  expect(byAction(main, TopBarAction.Console)).toMatchObject({ disabled: true })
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
    following: { mirrors: consoleOnly },
    pendingClipboard: true,
    readiness: ShellReadiness.Ready,
    parts: { ...ctx.parts, topBar },
  })
  expect(models[0]).toMatchObject({
    live: true,
    following: true,
    consoleAvailable: true,
    empty: false,
    pendingClipboard: false,
  })
  ui.following(consoleOnly)
  ui.setPendingClipboard(true)
  expect(button.disabled).toBe(true)
  expect(copy.disabled).toBe(true)
  button.disabled = false
  copy.disabled = false
  button.click()
  copy.click()
  ui.following(undefined)
  expect(models.at(-1)).toMatchObject({ following: true, consoleAvailable: false })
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
