import { expect, test } from 'bun:test'
import { Controls } from '../../src/ui/shell/controls'
import { FakeDocument, FakeEvent } from './wm/fake-dom'

function setup(active = () => true) {
  const doc = new FakeDocument()
  const parent = doc.createElement('div')
  doc.body.append(parent)
  const owner = new AbortController()
  const controls = new Controls(
    parent as unknown as HTMLElement,
    owner.signal,
    { enabled: true },
    active,
  )
  return {
    doc,
    parent,
    owner,
    controls,
    slot: controls.slot as unknown as ReturnType<FakeDocument['createElement']>,
  }
}

test('delegates mousedown and click on the slot without attaching per-button listeners', () => {
  const { doc, owner, controls, slot } = setup()
  const first = doc.createElement('button')
  const second = doc.createElement('button')
  const icon = doc.createElement('span')
  const nested = doc.createElement('span')
  icon.append(nested)
  first.append(icon)
  const plain = doc.createElement('button')
  slot.append(first, second, plain)

  const clicks: string[] = []
  controls.add(first as unknown as HTMLButtonElement, () => clicks.push('first'))
  controls.add(second as unknown as HTMLButtonElement, () => clicks.push('second'))

  expect(first.listenerCount('mousedown')).toBe(0)
  expect(first.listenerCount('click')).toBe(0)
  expect(second.listenerCount('mousedown')).toBe(0)
  expect(second.listenerCount('click')).toBe(0)
  expect(slot.listenerCount('mousedown')).toBe(1)
  expect(slot.listenerCount('click')).toBe(1)

  const nestedDown = new FakeEvent('mousedown')
  nested.dispatchEvent(nestedDown)
  expect(nestedDown.defaultPrevented).toBe(true)

  const plainDown = new FakeEvent('mousedown')
  plain.dispatchEvent(plainDown)
  expect(plainDown.defaultPrevented).toBe(false)

  nested.click()
  second.click()
  plain.click()
  expect(clicks).toEqual(['first', 'second'])

  owner.abort()
  expect(slot.listenerCount('mousedown')).toBe(0)
  expect(slot.listenerCount('click')).toBe(0)
})

test('ignores disabled, unavailable, released, and detached buttons', () => {
  const { doc, owner, controls, slot } = setup()
  const button = doc.createElement('button')
  const label = doc.createElement('span')
  button.append(label)
  slot.append(button)

  let clicks = 0
  const release = controls.add(
    button as unknown as HTMLButtonElement,
    () => clicks++,
    (model) => model.enabled,
  )

  controls.update({ enabled: false })
  expect(button.disabled).toBe(true)
  label.click()
  button.disabled = false
  label.click()
  expect(clicks).toBe(0)

  controls.update({ enabled: true })
  button.disabled = true
  label.click()
  expect(clicks).toBe(0)

  button.disabled = false
  label.click()
  expect(clicks).toBe(1)

  release()
  const downAfterRelease = new FakeEvent('mousedown')
  label.dispatchEvent(downAfterRelease)
  expect(downAfterRelease.defaultPrevented).toBe(false)
  label.click()
  expect(clicks).toBe(1)

  const second = doc.createElement('button')
  slot.append(second)
  controls.add(second as unknown as HTMLButtonElement, () => clicks++)
  second.remove()
  second.click()
  expect(clicks).toBe(1)

  owner.abort()
})
