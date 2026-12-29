import { expect, test } from 'bun:test'
import {
  ARRANGE_ENTRIES,
  ArrangeAction,
  LayerKind,
  LayoutMode,
  MAIN_OUTPUT,
  WmCommandKind,
  WmShortcut,
  type CatalogueEntry,
  type LayerEntry,
} from '../../../src/wm'
import { FakeEvent } from './fake-dom'
import { addTerminal, createViews, MOBILE_VIEWPORT } from './harness'

const launcher: LayerEntry = {
  id: 'launcher',
  kind: LayerKind.Launcher,
  parentId: null,
  connectionGen: null,
  holdsFocus: true,
  dismissOnEscape: true,
  dismissOnOutside: true,
}

function open() {
  const h = createViews()
  h.mount(addTerminal('a'))
  const { mount } = h.mount(addTerminal('b'))
  const doc = h.doc as unknown as Document
  const target = h.engine.focusedId
  const execute = (id: CatalogueEntry['id']) => h.views.executeCommand(doc, id, target)
  h.engine.run([{ kind: WmCommandKind.OpenLayer, layer: launcher }])
  const dismiss = () => h.engine.run([{ kind: WmCommandKind.LayerEscape }])
  return { h, doc, mount, execute, dismiss }
}

test('a captured action runs after the launcher returns focus and uses the same commands as keys', () => {
  const { h, execute, dismiss } = open()
  expect(execute(WmShortcut.CloseFocused)).toBe(false)
  dismiss()
  expect(execute(WmShortcut.ToggleMaximize)).toBe(true)
  expect(h.engine.get('b')!.requested.maximized).toBe(true)
  h.doc.body.dispatchEvent(new FakeEvent('keydown', { altKey: true, shiftKey: true, code: 'KeyM' }))
  expect(h.engine.get('b')!.requested.maximized).toBe(false)
  expect(execute(WmShortcut.FocusPrev)).toBe(true)
  expect(h.engine.focusedId).toBe('a')
  expect(execute(WmShortcut.FocusNext)).toBe(false)
  expect(execute(WmShortcut.CloseFocused)).toBe(false)
  expect(h.log.closes).toEqual([])
  h.abort.abort()
})

test('the palette can invoke every arrangement, including entries with no key binding', () => {
  const { h, execute, dismiss } = open()
  dismiss()
  for (const entry of ARRANGE_ENTRIES) {
    expect(execute(entry.id)).toBe(true)
    expect(h.log.reports.at(-1)!.command).toEqual(entry.command('b'))
  }
  h.abort.abort()
})

function expectStale({ h, execute }: ReturnType<typeof open>) {
  const before = h.engine.serialize()
  expect(execute(WmShortcut.CloseFocused)).toBe(false)
  expect(execute(WmShortcut.ToggleFullscreen)).toBe(false)
  expect(execute(ArrangeAction.StepLeft)).toBe(false)
  expect(execute(WmShortcut.FocusNext)).toBe(false)
  expect(h.log.closes).toEqual([])
  expect(h.log.reports).toEqual([])
  expect(h.engine.serialize()).toEqual(before)
  h.abort.abort()
}

test('closing the target behind the launcher never redirects its command to the next window', () => {
  const menu = open()
  menu.h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'b' }])
  menu.dismiss()
  expect(menu.h.engine.focusedId).toBe('a')
  expectStale(menu)
})

test('a live window behind the new front window cannot be targeted', () => {
  const menu = open()
  menu.h.engine.run([{ kind: WmCommandKind.Focus, id: 'a', keepLayers: true }])
  menu.dismiss()
  expect(menu.h.engine.focusedId).toBe('a')
  expectStale(menu)
})

test('a withdrawn mount cannot receive a command, even before its engine window closes', () => {
  const menu = open()
  menu.dismiss()
  menu.h.views.unregisterMount('b', menu.mount as unknown as HTMLElement)
  expect(menu.h.engine.focusedId).toBe('b')
  expectStale(menu)
})

test('output commands work on empty desktops and stop when the presentation ends', () => {
  const h = createViews()
  const doc = h.doc as unknown as Document
  const execute = (id: CatalogueEntry['id']) => h.views.executeCommand(doc, id, null)
  expect(execute(WmShortcut.CycleLayout)).toBe(true)
  expect(h.engine.layoutOf(MAIN_OUTPUT)).toBe(LayoutMode.Scrolling)
  expect(execute(WmShortcut.NewTerminal)).toBe(true)
  h.views.setNewTerminalAvailable(false)
  expect(execute(WmShortcut.NewTerminal)).toBe(false)
  h.views.setNewTerminalAvailable(true)
  h.mount(addTerminal('a'))
  expect(execute(WmShortcut.CloseFocused)).toBe(false)
  h.presentation.abort()
  expect(execute(WmShortcut.NewTerminal)).toBe(false)
  expect(execute(WmShortcut.FocusNext)).toBe(false)
  expect(h.newTerminals).toBe(1)
  expect(h.log.closes).toEqual([])
  h.abort.abort()
})

test('a phone rejects desktop layout commands even before its new frame is drawn', () => {
  const { h, execute, dismiss } = open()
  dismiss()
  h.engine.run([
    { kind: WmCommandKind.SetViewport, output: MAIN_OUTPUT, viewport: MOBILE_VIEWPORT },
  ])
  const before = h.engine.serialize()
  expect(execute(WmShortcut.CycleLayout)).toBe(false)
  expect(execute(WmShortcut.ToggleMaximize)).toBe(false)
  expect(execute(WmShortcut.ToggleFullscreen)).toBe(false)
  expect(h.engine.serialize()).toEqual(before)
  h.abort.abort()
})
