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
  expect(slot.listenerCount('click')).toBe(2)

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

test('a button bound or rebound during its own click does not run the new action until the next click', () => {
  const { doc, owner, controls, slot } = setup()
  const power = doc.createElement('button')
  slot.append(power)

  const ran: string[] = []
  let boundPower = false
  power.addEventListener('click', () => {
    if (boundPower) return
    boundPower = true
    controls.add(power as unknown as HTMLButtonElement, () => ran.push('powerOff'))
  })

  // First click binds powerOff while slot had no prior delegated listeners.
  power.click()
  expect(ran).toEqual([])
  power.click()
  expect(ran).toEqual(['powerOff'])

  // Unbound button when slot already has delegated listeners.
  const late = doc.createElement('button')
  slot.append(late)
  let boundLate = false
  late.addEventListener('click', () => {
    if (boundLate) return
    boundLate = true
    controls.add(late as unknown as HTMLButtonElement, () => ran.push('latePowerOff'))
  })
  late.click()
  expect(ran).toEqual(['powerOff'])
  late.click()
  expect(ran).toEqual(['powerOff', 'latePowerOff'])

  // Existing bound button released and rebound to a new action during its own click.
  const swapped = doc.createElement('button')
  slot.append(swapped)
  const release = controls.add(swapped as unknown as HTMLButtonElement, () => ran.push('safe'))
  let rebound = false
  swapped.addEventListener('click', () => {
    if (rebound) return
    rebound = true
    release()
    controls.add(swapped as unknown as HTMLButtonElement, () => ran.push('reboundPowerOff'))
  })
  swapped.click()
  expect(ran).toEqual(['powerOff', 'latePowerOff'])
  swapped.click()
  expect(ran).toEqual(['powerOff', 'latePowerOff', 'reboundPowerOff'])

  owner.abort()
})
