import { afterAll, beforeAll, expect, test } from 'bun:test'
import { ShellReadiness } from '../../src/session/shell-startup'
import type { View } from '../../src/terminal/terminal'
import type { ConfirmBar } from '../../src/ui/confirm-bar'
import { ConsoleUi } from '../../src/ui/shell/console-mode'
import { ConsolePlacement } from '../../src/ui/shell/console-panel'
import { DesktopUi } from '../../src/ui/shell/desktop-mode'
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
import { FakeElement, FakeEvent } from './wm/fake-dom'
import { addTerminal, addWayland, createViews, MOBILE_VIEWPORT } from './wm/harness'

const STARTING = 'Starting shell…'

// The launcher asks whether the focused element is one it can blur.
beforeAll(() => Reflect.set(globalThis, 'HTMLElement', FakeElement))
afterAll(() => Reflect.deleteProperty(globalThis, 'HTMLElement'))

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
    openFirst: () => opening.promise,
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
    bar: {} as ConfirmBar,
    signal: h.abort.signal,
    newTerminal: () => Promise.resolve(null),
    confirmClipboard: () => {},
    power: () => {},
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
  ui.booted()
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
  ui.booted()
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
  ui.booted()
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
  ui.booted()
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
  ui.booted()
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
  new ConsoleUi(ctx).booted()
  expect(calls).toEqual(['console'])
  expect(h.doc.activeElement).toBe(consoleInput)
})
