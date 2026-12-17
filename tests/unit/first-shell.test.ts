import { afterAll, beforeAll, expect, test } from 'bun:test'
import { ShellReadiness } from '../../src/session/shell-startup'
import type { View } from '../../src/terminal/terminal'
import type { ConfirmBar } from '../../src/ui/confirm-bar'
import { FirstShell } from '../../src/ui/first-shell'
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

/** A mode's `ShellUiContext`, with a Terminal 1 that opens when the test says so. */
function context(shell: ShellModeValue, phone = false) {
  const h = createViews({ shell, ...(phone ? { viewport: MOBILE_VIEWPORT } : {}) })
  const main = h.doc.createElement('main')
  const console = h.doc.createElement('div')
  const consoleInput = h.doc.createElement('textarea')
  console.append(consoleInput)
  h.root.append(console)
  h.doc.body.append(main)
  const opening = Promise.withResolvers<string | null>()
  const calls: string[] = []
  const terminals = {
    console: { focus: () => consoleInput.focus() } as unknown as View,
    holdingInput: true,
    useConsole: () => calls.push('console'),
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
  return { h, main, console, consoleInput, ctx, opening, calls }
}

const byClass = (root: FakeElement, name: string) =>
  root.findFirst((el) => el.classList.contains(name))!
const byAction = (root: FakeElement, action: string) =>
  root.findFirst((el) => el.dataset.action === action)!

/** Lets the mode react to a promise the test settled. */
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

test('Desktop keeps the console on the stage and typable until Terminal 1 opens', async () => {
  const { h, main, console, consoleInput, ctx, opening } = context(ShellMode.Desktop)
  const ui = new DesktopUi(ctx)
  const title = byClass(main, 'wos-top-title')
  consoleInput.focus()
  ui.status(STARTING)
  ui.booted()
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

test('when Terminal 1 cannot open, the console stays in front and a later one shows progress', async () => {
  const { h, main, ctx, opening } = context(ShellMode.Desktop)
  const ui = new DesktopUi(ctx)
  const title = byClass(main, 'wos-top-title')
  ui.status(STARTING)
  ui.booted()
  opening.resolve(null)
  await settled()
  ui.shellChanged(ShellReadiness.Ended)
  expect(title.textContent).toBe('')
  expect(ui.consoleInFront()).toBe(true)
  expect(byClass(h.root, 'wos-desktop-hint').hidden).toBe(false)
  expect(byAction(main, TopBarAction.NewTerminal)).toMatchObject({ disabled: false })

  ui.shellChanged(ShellReadiness.Starting)
  ui.status(STARTING)
  expect(title.textContent).toBe(STARTING)
})

test('a boot that stops while Terminal 1 opens leaves the console on the stage', async () => {
  const { main, console, ctx, opening } = context(ShellMode.Desktop)
  const ui = new DesktopUi(ctx)
  ui.booted()
  ui.stopped()
  ui.status('System halted.')
  opening.resolve(null)
  await settled()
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

/** One boot's `FirstShell`, what it reported, and shells that settle when the test says so. */
function boot() {
  const changes: ShellReadiness[] = []
  const first = new FirstShell((readiness) => changes.push(readiness))
  const shell = () => {
    const { promise, resolve } = Promise.withResolvers<ShellReadiness>()
    const followed = first.follow(promise)
    return async (readiness: ShellReadiness) => {
      resolve(readiness)
      await followed
    }
  }
  return { changes, shell }
}

const { Starting, Ready, Ended } = ShellReadiness

test('a boot has a shell from the first one that is ready, whatever comes later', async () => {
  const { changes, shell } = boot()
  const one = shell()
  const two = shell()
  expect(changes).toEqual([])
  await two(Ready)
  expect(changes).toEqual([Ready])
  await one(Ended)
  await shell()(Ended)
  expect(changes).toEqual([Ready])
})

test('a boot has no shell only while none is on its way', async () => {
  const { changes, shell } = boot()
  const one = shell()
  const two = shell()
  await one(Ended)
  expect(changes).toEqual([])
  await two(Ended)
  expect(changes).toEqual([Ended])
  const three = shell()
  expect(changes).toEqual([Ended, Starting])
  await three(Ready)
  expect(changes).toEqual([Ended, Starting, Ready])
})
