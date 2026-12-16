import { describe, expect, test } from 'bun:test'
import {
  Launcher,
  LauncherCommand,
  LauncherItem,
  type LauncherActions,
} from '../../src/ui/shell/launcher'
import type { ShellWm } from '../../src/ui/shell/wm'
import { LayoutMode, WmCommandKind, type LayerEntry } from '../../src/wm'
import { FakeEvent, type FakeElement, type FakeEventInit } from './wm/fake-dom'
import { createViews, type ViewHarness } from './wm/harness'

const NO_ACTIONS: LauncherActions = {
  newTerminal: () => {},
  toggleConsole: () => {},
  setLayout: () => {},
  reboot: () => {},
  powerOff: () => {},
  openChanged: () => {},
}

interface LauncherHarness {
  readonly h: ViewHarness
  readonly launcher: Launcher
  readonly abort: AbortController
  /** The focused item's `data-item` (and `data-layout` for layouts). */
  focused(): string | undefined
  key(init: FakeEventInit): FakeEvent
}

/** A launcher on the window manager's fake document, with the shell surface it uses. */
function openLauncher(live: boolean): LauncherHarness {
  const h = createViews()
  const doc = h.doc as unknown as Document
  const wm = {
    keys: h.views.keys(doc)!,
    views: h.views,
    isOpen: (id: string) => h.engine.layers.some((layer) => layer.id === id),
    openLayer: (layer: LayerEntry) => h.engine.run([{ kind: WmCommandKind.OpenLayer, layer }]),
  } as unknown as ShellWm
  const abort = new AbortController()
  const launcher = new Launcher(doc, wm, NO_ACTIONS, abort.signal)
  h.doc.body.append(launcher.element as unknown as FakeElement)
  launcher.setLive(live)
  launcher.show()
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
