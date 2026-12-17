import { afterAll, beforeAll, expect, test } from 'bun:test'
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
  type LayerEntry,
  type ShellModeValue,
} from '../../src/wm'
import { FakeElement } from './wm/fake-dom'
import { addTerminal, createViews, MOBILE_VIEWPORT } from './wm/harness'

const STARTING = 'Starting shell…'

// The launcher asks whether the focused element is one it can blur.
beforeAll(() => Reflect.set(globalThis, 'HTMLElement', FakeElement))
afterAll(() => Reflect.deleteProperty(globalThis, 'HTMLElement'))

/** A mode's `ShellUiContext`, with terminals that open and become ready when the test says so. */
function context(shell: ShellModeValue, phone = false) {
  const h = createViews({ shell, ...(phone ? { viewport: MOBILE_VIEWPORT } : {}) })
  const main = h.doc.createElement('main')
  const console = h.doc.createElement('div')
  const consoleInput = h.doc.createElement('textarea')
  console.append(consoleInput)
  h.root.append(console)
  h.doc.body.append(main)
  const opening = Promise.withResolvers<string | null>()
  const ready = Promise.withResolvers<void>()
  const calls: string[] = []
  const terminals = {
    console: { focus: () => consoleInput.focus() } as unknown as View,
    holdingInput: true,
    windowReady: () => ready.promise,
    consoleReady: () => ready.promise,
    dropInput: () => calls.push('drop'),
    deliverToConsole: () => calls.push('deliver'),
  }
  const wm = {
    engine: h.engine,
    views: h.views,
    keys: h.views.keys(h.doc as unknown as Document)!,
    toggleOverview: () => h.views.toggleOverview(),
    isOpen: (id: string) => h.engine.layers.some((layer) => layer.id === id),
    openLayer: (layer: LayerEntry) => h.engine.run([{ kind: WmCommandKind.OpenLayer, layer }]),
    closeLayer: (id: string) =>
      h.engine.run([{ kind: WmCommandKind.DismissLayer, id, reason: DismissReason.Owner }]),
  }
  const ctx: ShellUiContext = {
    main: main as unknown as HTMLElement,
    stage: h.root as unknown as HTMLElement,
    console: console as unknown as HTMLElement,
    wm: wm as unknown as ShellWm,
    terminals: terminals as unknown as Terminals,
    bar: {} as ConfirmBar,
    signal: h.abort.signal,
    newTerminal: () => opening.promise,
    confirmClipboard: () => {},
    power: () => {},
  }
  return { h, main, console, consoleInput, ctx, opening, ready, calls }
}

const byClass = (root: FakeElement, name: string) =>
  root.findFirst((el) => el.classList.contains(name))!
const byAction = (root: FakeElement, action: string) =>
  root.findFirst((el) => el.dataset.action === action)!

/** Lets the mode react to a promise the test settled. */
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

test('Desktop keeps the console on the stage and typable until Terminal 1 opens', async () => {
  const { h, main, console, consoleInput, ctx, opening, ready, calls } = context(ShellMode.Desktop)
  const ui = new DesktopUi(ctx)
  const title = byClass(main, 'wos-top-title')
  consoleInput.focus()
  ui.status(STARTING)
  let booted = false
  void ui.booted().then(() => {
    booted = true
  })
  expect(console.dataset.placement).toBe(ConsolePlacement.Stage)
  expect(h.doc.activeElement).toBe(consoleInput)
  expect(byAction(main, TopBarAction.NewTerminal)).toMatchObject({ disabled: true })
  expect(title.textContent).toBe(STARTING)
  // Nothing has opened yet, and the empty desktop's hint would say it never will.
  expect(byClass(h.root, 'wos-desktop-hint').hidden).toBe(true)

  h.mount(addTerminal('terminal-1', { title: 'Terminal 1', focus: true }))
  opening.resolve('terminal-1')
  await settled()
  expect(console.dataset.placement).toBe(ConsolePlacement.Panel)
  expect(byAction(main, TopBarAction.NewTerminal)).toMatchObject({ disabled: false })
  // The window is up, but its shell is not: the bar still says so.
  expect(title.textContent).toBe(STARTING)
  expect(booted).toBe(false)

  ready.resolve()
  await settled()
  expect(booted).toBe(true)
  expect(title.textContent).toBe('Terminal 1')
  // "Ready" and later notes go to the status line; the bar follows the windows from here on.
  ui.status('Ready · /home/user · OPFS')
  expect(title.textContent).toBe('Terminal 1')
  expect(calls).toEqual([])
})

test('a phone shows progress in the app pill, which stays usable', async () => {
  const { h, main, ctx, opening, ready } = context(ShellMode.Desktop, true)
  const ui = new DesktopUi(ctx)
  ui.status(STARTING)
  void ui.booted()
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
  ready.resolve()
  await settled()
  expect(name.textContent).toBe('Terminal 1')
})

test('when Terminal 1 cannot open, the desktop is live and its typing is dropped', async () => {
  const { h, main, ctx, opening, calls } = context(ShellMode.Desktop)
  const ui = new DesktopUi(ctx)
  const booted = ui.booted()
  opening.resolve(null)
  await booted
  expect(calls).toEqual(['drop'])
  expect(byClass(h.root, 'wos-desktop-hint').hidden).toBe(false)
  expect(byAction(main, TopBarAction.NewTerminal)).toMatchObject({ disabled: false })
})

test('a boot that stops while Terminal 1 opens leaves the console on the stage', async () => {
  const { main, console, ctx, opening, calls } = context(ShellMode.Desktop)
  const ui = new DesktopUi(ctx)
  const booted = ui.booted()
  ui.stopped()
  ui.status('System halted.')
  opening.resolve(null)
  await booted
  expect(console.dataset.placement).toBe(ConsolePlacement.Stage)
  expect(byClass(main, 'wos-top-title').textContent).toBe('System halted.')
  expect(calls).toEqual([])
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

test('in Console mode the console takes the typing and decides when the boot is ready', async () => {
  const { h, consoleInput, ctx, ready, calls } = context(ShellMode.Console)
  const ui = new ConsoleUi(ctx)
  let booted = false
  void ui.booted().then(() => {
    booted = true
  })
  expect(calls).toEqual(['deliver'])
  expect(h.doc.activeElement).toBe(consoleInput)
  await settled()
  expect(booted).toBe(false)
  ready.resolve()
  await settled()
  expect(booted).toBe(true)
})
