import { expect, test } from 'bun:test'
import { TouchKeys } from '../../src/ui/accessory'
import { LayerKind, type LayerKindValue, type WmFrame } from '../../src/wm'
import { FakeDocument } from './wm/fake-dom'

function touchKeys() {
  const doc = new FakeDocument()
  const row = doc.createElement('div')
  const main = doc.createElement('main')
  const keys = new TouchKeys(
    row as unknown as HTMLElement,
    main as unknown as HTMLElement,
    () => undefined,
  )
  const render = (...kinds: LayerKindValue[]) => {
    const layers = kinds.map((kind) => ({ kind }))
    keys.render({ keysVisible: true, layers } as unknown as WmFrame, false)
  }
  const inUse = () => !row.hasAttribute('data-covered') && !row.inert
  return { keys, render, inUse, row }
}

test('the row gives way to the picker’s cards, and comes back with the app', () => {
  const { keys, render, inUse } = touchKeys()
  render()
  expect(inUse()).toBe(true)
  render(LayerKind.Overview)
  keys.cover(true)
  expect(inUse()).toBe(false)
  render()
  keys.cover(false)
  expect(inUse()).toBe(true)
})

test('a console opened over the picker has the row, whichever comes first', () => {
  const { keys, render, inUse } = touchKeys()
  keys.cover(true)
  render(LayerKind.Overview, LayerKind.ConsolePanel)
  expect(inUse()).toBe(true)
  // The cards are still moving under the console.
  keys.cover(false)
  keys.cover(true)
  expect(inUse()).toBe(true)
  render(LayerKind.Overview)
  expect(inUse()).toBe(false)
})

test('disposing touch keys retires their controls and leaves unrelated children alone', () => {
  const { row, keys } = touchKeys()
  const stale = row.children[0] as unknown as HTMLButtonElement
  const sibling = row.ownerDocument.createElement('button')
  row.append(sibling)
  keys.dispose()
  expect(row.children).toHaveLength(1)
  expect(row.children[0]).toBe(sibling)
  expect(stale.onclick).toBeNull()
})
