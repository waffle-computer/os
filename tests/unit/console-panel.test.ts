import { expect, test } from 'bun:test'
import { ConsolePanel } from '../../src/ui/shell/console-panel'
import type { ShellWm } from '../../src/ui/shell/wm'
import type { View } from '../../src/terminal/terminal'
import type { LayerEntry } from '../../src/wm'
import { FakeDocument, type FakeElement } from './wm/fake-dom'

/** `/dev/console` in its host element, with the layer bookkeeping `ConsolePanel` drives. */
function consolePanel() {
  const doc = new FakeDocument()
  const root = doc.createElement('section')
  const input = doc.createElement('textarea')
  root.append(input)
  doc.body.append(root)
  const open = new Set<string>()
  const wm = {
    views: { registerLayerElement: () => {} },
    isOpen: (id: string) => open.has(id),
    openLayer: (layer: LayerEntry) => open.add(layer.id),
    closeLayer: (id: string) => open.delete(id),
  }
  const view = { focus: () => input.focus() }
  const changes: boolean[] = []
  const panel: ConsolePanel = new ConsolePanel(
    root as unknown as HTMLElement,
    wm as unknown as ShellWm,
    view as unknown as View,
    new AbortController().signal,
    () => changes.push(panel.open),
  )
  return { doc, root, input, panel, changes }
}

const placementOf = (root: FakeElement) => root.dataset.placement

test('moving the console off the stage takes keyboard focus out of it', () => {
  const { doc, root, input, panel, changes } = consolePanel()
  // Booting focuses the console on the stage.
  input.focus()
  expect(placementOf(root)).toBe('stage')
  // A shell is live: the console moves into its closed panel before Terminal 1 opens, and stays
  // there if Terminal 1 never opens. Keys typed meanwhile must not run in the hidden console.
  panel.toPanel()
  expect(placementOf(root)).toBe('panel')
  expect(doc.activeElement).toBeNull()

  // Opening the panel focuses the console; closing it gives focus back to the page.
  panel.show()
  expect(doc.activeElement).toBe(input)
  panel.hide()
  expect(doc.activeElement).toBeNull()
  // The console's shell was in front while the panel was open.
  expect(changes).toEqual([true, false])
})

test('focus outside the console stays where it is', () => {
  const { doc, panel } = consolePanel()
  const button = doc.createElement('button')
  doc.body.append(button)
  button.focus()
  panel.toPanel()
  expect(doc.activeElement).toBe(button)
})
