import { describe, expect, test } from 'bun:test'
import {
  Launcher,
  LauncherCommand,
  LauncherItem,
  type LauncherActions,
} from '../../src/ui/shell/launcher'
import { defaultLauncher } from '../../src/ui/defaults'
import type { ShellWm } from '../../src/ui/shell/wm'
import {
  CardLook,
  DismissReason,
  LayoutMode,
  WmCommandKind,
  type CardLookValue,
  type LayerEntry,
} from '../../src/wm'
import { type FakeElement, FakeEvent, type FakeEventInit } from './wm/fake-dom'
import { createViews, type ViewHarness } from './wm/harness'

const NO_ACTIONS: LauncherActions = {
  active: () => true,
  newTerminal: () => {},
  toggleConsole: () => {},
  openDesktop: () => {},
  setLayout: () => {},
  setCardLook: () => {},
  reboot: () => {},
  powerOff: () => {},
  openChanged: () => {},
  fail: () => {},
}

interface LauncherHarness {
  readonly h: ViewHarness
  readonly launcher: Launcher
  readonly abort: AbortController
  /** The focused item's `data-item` (and `data-layout` for layouts). */
  focused(): string | undefined
  key(init: FakeEventInit): FakeEvent
}

function createLauncherWm(h: ViewHarness): ShellWm {
  const doc = h.doc as unknown as Document
  return {
    engine: h.engine,
    keys: h.views.keys(doc)!,
    views: h.views,
    isOpen: (id: string) => h.engine.layers.some((layer) => layer.id === id),
    closeLayer: (id: string) =>
      h.engine.run([{ kind: WmCommandKind.DismissLayer, id, reason: DismissReason.Owner }]),
    openLayer: (layer: LayerEntry) => h.engine.run([{ kind: WmCommandKind.OpenLayer, layer }]),
  } as unknown as ShellWm
}

/** A launcher on the window manager's fake document, with the shell surface it uses. */
function createLauncher(
  live: boolean,
  actions: Partial<LauncherActions> = {},
  build = defaultLauncher,
): LauncherHarness {
  const h = createViews()
  const doc = h.doc as unknown as Document
  const wm = createLauncherWm(h)
  const abort = new AbortController()
  const launcher = new Launcher(doc.body, wm, { ...NO_ACTIONS, ...actions }, abort.signal, build, {
    live,
    newTerminalAvailable: live,
    following: false,
    consoleAvailable: true,
    phone: false,
    launcherOpen: false,
    layout: LayoutMode.Floating,
    cardLook: CardLook.Stacked,
  })
  return {
    h,
    launcher,
    abort,
    focused: () => {
      const active = h.doc.activeElement
      if (!active) return undefined
      return [active.dataset.item, active.dataset.layout].filter(Boolean).join(':')
    },
    key: (init) => {
      const event = new FakeEvent('keydown', init)
      ;(h.doc.activeElement ?? h.doc.body).dispatchEvent(event)
      return event
    },
  }
}

function openLauncher(live: boolean, actions: Partial<LauncherActions> = {}): LauncherHarness {
  const harness = createLauncher(live, actions)
  harness.launcher.show()
  return harness
}

describe('Launcher keys', () => {
  test('arrows, Home and End move between enabled items and wrap', () => {
    const { key, focused } = openLauncher(true)
    expect(focused()).toBe(LauncherItem.NewTerminal)
    const steps = ['ArrowDown', 'ArrowDown', 'End', 'ArrowDown', 'ArrowUp', 'Home', 'ArrowUp'].map(
      (name) => {
        const event = key({ key: name, code: name })
        expect(event.defaultPrevented).toBe(true)
        return focused()
      },
    )
    expect(steps).toEqual([
      LauncherItem.Console,
      `${LauncherItem.Layout}:${LayoutMode.Floating}`,
      LauncherItem.PowerOff,
      LauncherItem.NewTerminal,
      LauncherItem.PowerOff,
      LauncherItem.NewTerminal,
      LauncherItem.PowerOff,
    ])
  })

  test('items that need a live shell are skipped while none runs', () => {
    const { key, focused } = openLauncher(false)
    expect(focused()).toBe(LauncherItem.Console)
    key({ key: 'ArrowUp', code: 'ArrowUp' })
    expect(focused()).toBe(`${LauncherItem.Layout}:${LayoutMode.Tiling}`)
  })

  test('only the menu binds them, and only unmodified', () => {
    const { h, key, focused, abort } = openLauncher(true)
    expect(h.views.keymap.label(LauncherCommand.Next)).toBe('ArrowDown')
    const shifted = key({ key: 'ArrowDown', code: 'ArrowDown', shiftKey: true })
    expect(shifted.defaultPrevented).toBe(false)
    expect(focused()).toBe(LauncherItem.NewTerminal)

    h.doc.body.focus()
    const outside = key({ key: 'ArrowDown', code: 'ArrowDown' })
    expect(outside.defaultPrevented).toBe(false)
    expect(h.doc.activeElement).toBe(h.doc.body)

    // A disposed launcher leaves no bindings behind.
    abort.abort()
    expect(h.views.keymap.label(LauncherCommand.Next)).toBeNull()
  })
})

describe('Window picker looks', () => {
  const phone = {
    live: true,
    newTerminalAvailable: true,
    following: false,
    consoleAvailable: true,
    phone: true,
    launcherOpen: true,
    layout: LayoutMode.Floating,
    cardLook: CardLook.Stacked,
  }
  const items = (launcher: Launcher) => {
    const found: FakeElement[] = []
    ;(launcher.element as unknown as FakeElement).findFirst((el) => {
      if (el.dataset.item === LauncherItem.CardLook) found.push(el)
      return false
    })
    return found
  }

  test('a phone has them in place of the window layouts', () => {
    const { launcher, key, focused } = openLauncher(true)
    launcher.update(phone)
    key({ key: 'ArrowDown', code: 'ArrowDown' })
    key({ key: 'ArrowDown', code: 'ArrowDown' })
    expect(focused()).toBe(LauncherItem.CardLook)
    for (const { textContent } of items(launcher).slice(1)) {
      key({ key: 'ArrowDown', code: 'ArrowDown' })
      expect(documentOf(launcher).activeElement!.textContent).toBe(textContent)
    }
    key({ key: 'ArrowDown', code: 'ArrowDown' })
    expect(focused()).toBe(LauncherItem.Reboot)
  })

  test('picking one closes the menu and asks for it, and the one in use is checked', () => {
    const asked: CardLookValue[] = []
    const { launcher } = openLauncher(true, { setCardLook: (look) => asked.push(look) })
    launcher.update({ ...phone, cardLook: CardLook.Overlap })
    const checked = items(launcher).filter((el) => el.attributes.get('aria-checked') === 'true')
    expect(checked.map((el) => el.textContent)).toEqual(['Overlapping'])
    items(launcher)[1]!.click()
    expect(asked).toEqual([CardLook.SideBySide])
    expect(launcher.open).toBe(false)
  })
})

function documentOf(launcher: Launcher) {
  return (launcher.element as unknown as FakeElement).ownerDocument
}

test('Open desktop is a live desktop action and runs after dismissing the launcher', () => {
  const calls: boolean[] = []
  const { launcher } = openLauncher(true, { openDesktop: () => calls.push(launcher.open) })
  const button = (launcher.element as unknown as FakeElement).findFirst(
    (item) => item.dataset.item === LauncherItem.OpenDesktop,
  )!
  const model = {
    live: true,
    newTerminalAvailable: true,
    following: false,
    consoleAvailable: true,
    phone: true,
    launcherOpen: true,
    layout: LayoutMode.Floating,
    cardLook: CardLook.Stacked,
  }
  launcher.update(model)
  expect(button.isInvisible).toBe(true)
  launcher.update({ ...model, phone: false })
  expect(button.isInvisible).toBe(false)
  button.click()
  expect(calls).toEqual([false])
  launcher.update({
    ...model,
    phone: false,
    live: false,
    newTerminalAvailable: false,
    launcherOpen: false,
  })
  expect(button).toMatchObject({ disabled: true })
})

test('the launcher releases its own keyboard focus before notifying the shell', () => {
  const focus: (FakeElement | null)[] = []
  let toggles = 0
  const { launcher, h, abort } = openLauncher(false, {
    toggleConsole: () => toggles++,
    openChanged: (open) => {
      if (!open) focus.push(h.doc.activeElement)
    },
  })
  const item = h.doc.activeElement!
  launcher.hide()
  launcher.dismissed()
  item.click()
  expect(toggles).toBe(0)
  expect(focus).toEqual([null])
  launcher.show()
  const prompt = h.doc.createElement('button')
  prompt.focus()
  launcher.hide()
  expect(focus.at(-1)).toBe(prompt)
  abort.abort()
  h.abort.abort()
})

test('a power action loses its authority if the tab starts following during dismissal', () => {
  let calls = 0
  const { launcher, h, abort } = openLauncher(true, {
    reboot: () => calls++,
    openChanged: (open) => {
      if (open) return
      launcher.update({
        live: true,
        following: true,
        newTerminalAvailable: false,
        consoleAvailable: false,
        phone: false,
        launcherOpen: false,
        layout: LayoutMode.Floating,
        cardLook: CardLook.Stacked,
      })
    },
  })
  h.doc.body.findFirst((el) => el.dataset.item === LauncherItem.Reboot)!.click()
  expect(launcher.open).toBe(false)
  expect(calls).toBe(0)
  launcher.show()
  expect(h.doc.activeElement?.dataset.item).toBe(LauncherItem.Layout)
  abort.abort()
  h.abort.abort()
})

test('defers menu DOM and key scope construction until first open and cleans up on abort', () => {
  let built = 0
  const { h, launcher, abort } = createLauncher(false, {}, (context) => {
    built++
    return defaultLauncher(context)
  })
  expect(built).toBe(0)
  expect(launcher.element).toBeUndefined()
  expect(h.doc.body.children).toHaveLength(1)
  expect(h.views.keymap.label(LauncherCommand.Next)).toBeNull()

  launcher.update({
    live: true,
    newTerminalAvailable: true,
    following: false,
    consoleAvailable: true,
    phone: false,
    launcherOpen: false,
    layout: LayoutMode.Tiling,
    cardLook: CardLook.Stacked,
  })
  expect(built).toBe(0)
  expect(h.doc.body.children).toHaveLength(1)

  launcher.show()
  expect(built).toBe(1)
  expect(launcher.element).toBeDefined()
  expect(h.doc.body.children).toHaveLength(2)
  expect(h.views.keymap.label(LauncherCommand.Next)).toBe('ArrowDown')
  expect(h.doc.activeElement?.dataset.item).toBe(LauncherItem.NewTerminal)

  const escape = new FakeEvent('keydown', { key: 'Escape', code: 'Escape' })
  h.doc.activeElement!.dispatchEvent(escape)
  launcher.dismissed()
  expect(launcher.open).toBe(false)
  expect(h.doc.activeElement).toBeNull()

  launcher.show()
  expect(built).toBe(1)
  expect(h.doc.activeElement?.dataset.item).toBe(LauncherItem.NewTerminal)

  abort.abort()
  expect(h.views.keymap.label(LauncherCommand.Next)).toBeNull()
  expect(h.doc.body.children).toHaveLength(1)
  h.abort.abort()
})

for (const stage of ['builder', 'initial update'] as const) {
  test(`failed lazy launcher ${stage} rolls back cleanly, reports once after teardown, and allows replacement`, () => {
    const boom = new Error(`Failed during ${stage}`)
    let disposed = 0
    const reported: Array<{
      readonly error: unknown
      readonly bodyChildren: number
      readonly keyLabel: string | null
    }> = []
    const { h, launcher, abort } = createLauncher(
      true,
      {
        fail(error) {
          reported.push({
            error,
            bodyChildren: h.doc.body.children.length,
            keyLabel: h.views.keymap.label(LauncherCommand.Next),
          })
          abort.abort()
        },
      },
      ({ slot, bind }) => {
        const button = slot.ownerDocument.createElement('button')
        slot.append(button)
        bind.newTerminal(button)
        if (stage === 'builder') throw boom
        return {
          update() {
            throw boom
          },
          dispose() {
            disposed++
            button.remove()
          },
        }
      },
    )

    launcher.show()
    expect(launcher.open).toBe(false)
    expect(launcher.element).toBeUndefined()
    expect(h.doc.body.children).toHaveLength(1)
    expect(h.views.keymap.label(LauncherCommand.Next)).toBeNull()
    expect(disposed).toBe(stage === 'initial update' ? 1 : 0)
    expect(reported).toEqual([{ error: boom, bodyChildren: 1, keyLabel: null }])

    // Retrying on the retired launcher does nothing.
    launcher.show()
    expect(reported).toHaveLength(1)
    expect(h.doc.body.children).toHaveLength(1)

    // A replacement launcher on the same document mounts and opens cleanly.
    const nextAbort = new AbortController()
    const doc = h.doc as unknown as Document
    const replacement = new Launcher(
      doc.body,
      createLauncherWm(h),
      NO_ACTIONS,
      nextAbort.signal,
      defaultLauncher,
      {
        live: true,
        newTerminalAvailable: true,
        following: false,
        consoleAvailable: true,
        phone: false,
        launcherOpen: false,
        layout: LayoutMode.Floating,
        cardLook: CardLook.Stacked,
      },
    )
    replacement.show()
    expect(replacement.open).toBe(true)
    expect(h.doc.activeElement?.dataset.item).toBe(LauncherItem.NewTerminal)
    nextAbort.abort()
    h.abort.abort()
  })
}

test('failed lazy launcher mount on an already-retired view rolls back without reporting failure', () => {
  const failures: unknown[] = []
  let abortRef!: AbortController
  const { h, launcher, abort } = createLauncher(
    true,
    { fail: (error) => failures.push(error) },
    ({ slot, bind }) => {
      const button = slot.ownerDocument.createElement('button')
      slot.append(button)
      bind.newTerminal(button)
      abortRef.abort()
      throw new Error('Retired during build')
    },
  )
  abortRef = abort
  launcher.show()
  expect(failures).toEqual([])
  expect(launcher.open).toBe(false)
  expect(h.doc.body.children).toHaveLength(1)
  expect(h.views.keymap.label(LauncherCommand.Next)).toBeNull()
  h.abort.abort()
})
