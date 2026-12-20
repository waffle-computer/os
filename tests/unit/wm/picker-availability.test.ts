import { expect, test } from 'bun:test'
import type { PickerAction, PickerActions } from '../../../src/wm'
import { defaultPicker, defaultWindowParts } from '../../../src/wm/defaults'
import { FakeEvent, type FakeElement } from './fake-dom'
import { fakeFooter } from './harness'
import {
  card,
  chord,
  escape,
  find,
  lift,
  MID_X,
  overviewOpen,
  phone,
  pointer,
} from './phone-harness'

const middle = { x: MID_X, y: 400 }

function chooser(ids: readonly string[], available?: PickerAction['available']) {
  const h = phone(...ids)
  h.presentation.abort()
  h.views.setNewTerminalAvailable(false)
  const calls: PickerActions[] = []
  const icon = h.doc.createElement('span')
  let mountedDisabled: boolean | undefined
  const action: PickerAction = {
    label: 'Open chooser',
    available,
    mount({ button }) {
      mountedDisabled = button.disabled
      button.append(icon as unknown as HTMLElement)
      return { update() {}, dispose() {} }
    },
    activate(actions) {
      calls.push(actions)
      actions.newTerminal()
    },
  }
  const picker = { ...defaultPicker, action }
  const parts = { ...defaultWindowParts, pageKeys: true, footer: fakeFooter(h), picker }
  h.output.present(parts, h.abort.signal)
  h.views.toggleOverview()
  function press(target: FakeElement = icon) {
    target.dispatchEvent(pointer('pointerdown', middle, 0))
  }
  function click(target: FakeElement = icon) {
    lift(h, middle)
    target.dispatchEvent(new FakeEvent('click', { detail: 1 }))
  }
  return { h, calls, icon, tile: icon.parentElement!, mountedDisabled, press, click }
}

test('a custom chooser can open while terminal requests are unavailable', () => {
  const { h, calls, mountedDisabled, press, click } = chooser(['one'])
  expect(mountedDisabled).toBe(false)
  press()
  click()
  expect(overviewOpen(h)).toBe(false)
  expect(calls).toHaveLength(1)
  expect(h.newTerminals).toBe(0)
  chord(h, 'Enter')
  expect(h.newTerminals).toBe(0)
  h.views.setNewTerminalAvailable(true)
  calls[0]!.newTerminal()
  expect(h.newTerminals).toBe(1)
  h.abort.abort()
  calls[0]!.newTerminal()
  expect(h.newTerminals).toBe(1)
})

test('a terminal-dependent nested action sees availability before mount and rejects stale taps', () => {
  const { h, calls, tile, mountedDisabled, press, click } = chooser(
    ['one'],
    ({ newTerminal }) => newTerminal,
  )
  expect(mountedDisabled).toBe(true)
  expect(tile).toHaveProperty('disabled', true)
  press()
  h.views.setNewTerminalAvailable(true)
  click()
  tile.focus()
  press()
  h.views.setNewTerminalAvailable(false)
  expect(h.doc.activeElement).toBe(card(h, 'one'))
  h.views.setNewTerminalAvailable(true)
  click(find(h, 'wos-overview'))
  press(card(h, 'one'))
  click()
  expect(overviewOpen(h)).toBe(true)
  expect(calls).toHaveLength(0)
  press()
  click()
  expect(calls).toHaveLength(1)
  expect(h.newTerminals).toBe(1)
  h.abort.abort()
})

test('an empty picker with an unavailable custom action focuses its glass', () => {
  const { h, tile, icon, calls } = chooser([], () => false)
  const glass = find(h, 'wos-overview')
  expect(h.doc.activeElement).toBe(glass)
  expect(tile).toHaveProperty('disabled', true)
  h.views.setNewTerminalAvailable(true)
  icon.click()
  expect(calls).toHaveLength(0)
  expect(h.doc.activeElement).toBe(glass)
  escape(h)
  h.clock.tick()
  expect(overviewOpen(h)).toBe(false)
  h.abort.abort()
})
