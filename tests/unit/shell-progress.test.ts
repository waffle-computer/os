import { expect, test } from 'bun:test'
import { ShellReadiness } from '../../src/session/shell-startup'
import type { View } from '../../src/terminal/terminal'
import { ConfirmBar, type Prompt } from '../../src/ui/confirm-bar'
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
  const starting = new DesktopUi({ ...ctx, signal: second.signal })
  starting.resume(ShellReadiness.Starting)
  starting.status(STARTING)
  expect(byClass(main, 'wos-top-app-title').textContent).toBe(STARTING)
  second.abort()
  const resumed = new DesktopUi(ctx)
  resumed.status(STARTING)
  resumed.resume(ShellReadiness.Ready)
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
  const ui = new DesktopUi(ctx)
  ui.resume(ShellReadiness.Ended)
  ui.status('Shell ended')
  const hint = byClass(h.root, 'wos-desktop-hint')
  expect(hint.hidden).toBe(false)
  expect(byClass(main, 'wos-top-title').textContent).toBe('')
  expect(calls).toEqual([])
  hint.querySelector('button')!.click()
  expect(calls).toEqual(['new'])
  h.abort.abort()
})

test('aborting as the launcher gives focus back cancels the chosen action', () => {
  const { h, main, ctx, calls } = context(ShellMode.Desktop)
  const view = new AbortController()
  const ui = new DesktopUi({ ...ctx, signal: view.signal })
  ui.resume(ShellReadiness.Ready)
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
  const ui = new DesktopUi({ ...ctx, signal: view.signal })
  ui.resume(ShellReadiness.Ready)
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
  const next = new ConsoleUi(ctx)
  next.resume(ShellReadiness.Ready)
  next.setPendingClipboard(true)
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
