import { expect, test } from 'bun:test'
import { ShellWm } from '../../../src/ui/shell/wm'
import { MAIN_OUTPUT } from '../../../src/wm'
import { defaultWindowParts } from '../../../src/wm/defaults'
import { FakeEvent } from './fake-dom'
import { fakeFooter } from './harness'
import {
  card,
  centred,
  chord,
  escape,
  find,
  focusOrder,
  lift,
  MID_X,
  overviewOpen,
  phone,
  pointer,
  swipe,
} from './phone-harness'

const point = { x: MID_X, y: 400 }

test('the disabled terminal slot stays in the strip and ignores clicks and the shortcut', () => {
  const h = phone('a', 'b')
  h.views.toggleOverview()
  const action = find(h, 'wos-card-new')
  const pose = action.style.transform
  ShellWm.prototype.setNewTerminalAvailable.call(h, false)
  expect(action).toHaveProperty('disabled', true)
  expect(action.attributes.get('aria-label')).toBe('New terminal')
  expect(focusOrder(h)).toEqual(['a', 'b', '+'])
  expect(action.style.transform).toBe(pose)
  action.click()
  chord(h, 'Enter')
  expect(h.newTerminals).toBe(0)
  expect(overviewOpen(h)).toBe(true)

  swipe(h, action, point, { x: MID_X + 260, y: point.y }, 800)
  expect(centred(h)).toBe('a')
  card(h, 'a').click()
  expect(h.engine.focusedId).toBe('a')
  chord(h, 'Enter')
  expect(h.newTerminals).toBe(0)
  h.views.setNewTerminalAvailable(true)
  chord(h, 'Enter')
  expect(h.newTerminals).toBe(1)
})

test('disabling the focused action moves focus to a card but leaves outside focus alone', () => {
  const h = phone('a')
  h.views.toggleOverview()
  const action = find(h, 'wos-card-new')
  action.focus()
  h.views.setNewTerminalAvailable(false)
  expect(h.doc.activeElement).toBe(card(h, 'a'))
  h.views.setNewTerminalAvailable(true)
  expect(h.doc.activeElement).toBe(card(h, 'a'))
  const outside = h.doc.createElement('input')
  h.doc.body.append(outside)
  outside.focus()
  h.views.setNewTerminalAvailable(false)
  h.views.setNewTerminalAvailable(true)
  expect(h.doc.activeElement).toBe(outside)
  action.click()
  expect(h.newTerminals).toBe(1)
  expect(overviewOpen(h)).toBe(false)
})

test('hiding the picker releases only its own focus', () => {
  const h = phone('a')
  h.views.toggleOverview()
  expect(h.doc.activeElement).toBe(card(h, 'a'))
  escape(h)
  h.clock.tick()
  expect(h.doc.activeElement).toBeNull()

  h.views.toggleOverview()
  const outside = h.doc.createElement('input')
  h.doc.body.append(outside)
  outside.focus()
  h.views.toggleOverview()
  h.clock.tick()
  expect(overviewOpen(h)).toBe(false)
  expect(h.doc.activeElement).toBe(outside)
})

test('an empty picker can hold focus and close with Escape without an enabled action', () => {
  const h = phone()
  h.views.toggleOverview()
  const glass = find(h, 'wos-overview')
  expect(h.doc.activeElement).toBe(find(h, 'wos-card-new'))
  h.views.setNewTerminalAvailable(false)
  expect(h.doc.activeElement).toBe(glass)
  escape(h)
  h.clock.tick()
  expect(overviewOpen(h)).toBe(false)
  expect(h.doc.activeElement).toBeNull()
  h.views.toggleOverview()
  expect(h.doc.activeElement).toBe(glass)
  h.views.setNewTerminalAvailable(true)
  expect(h.doc.activeElement).toBe(glass)
  find(h, 'wos-card-new').click()
  expect(h.newTerminals).toBe(1)
})

test('a tap that saw the action disabled cannot activate it or dismiss the picker as glass', () => {
  const h = phone('a')
  h.views.toggleOverview()
  const action = find(h, 'wos-card-new')
  for (const target of [action, find(h, 'wos-overview')]) {
    action.dispatchEvent(pointer('pointerdown', point, 0))
    h.views.setNewTerminalAvailable(false)
    h.views.setNewTerminalAvailable(true)
    lift(h, point)
    target.dispatchEvent(new FakeEvent('click', { detail: 1 }))
    expect(overviewOpen(h)).toBe(true)
    expect(h.newTerminals).toBe(0)
  }
  h.views.setNewTerminalAvailable(false)
  action.dispatchEvent(pointer('pointerdown', point, 0))
  h.views.setNewTerminalAvailable(true)
  lift(h, point)
  action.dispatchEvent(new FakeEvent('click', { detail: 1 }))
  expect(h.newTerminals).toBe(0)
  expect(overviewOpen(h)).toBe(true)
  action.dispatchEvent(pointer('pointerdown', point, 0))
  lift(h, point)
  action.dispatchEvent(new FakeEvent('click', { detail: 1 }))
  expect(h.newTerminals).toBe(1)
  expect(overviewOpen(h)).toBe(false)
})

test.each(['output', 'presentation'])(
  'a replacement %s inherits availability and ignores the previous press',
  (scope) => {
    const h = phone('a')
    h.views.toggleOverview()
    const old = find(h, 'wos-card-new')
    old.dispatchEvent(pointer('pointerdown', point, 0))
    const abort = new AbortController()
    let output = h.output
    if (scope === 'output') {
      h.abort.abort()
      output = h.views.attachOutput(MAIN_OUTPUT, h.root as unknown as HTMLElement, abort.signal)
    } else {
      h.presentation.abort()
    }
    expect(overviewOpen(h)).toBe(false)
    h.views.setNewTerminalAvailable(false)
    output.present({ ...defaultWindowParts, pageKeys: true, footer: fakeFooter(h) }, abort.signal)
    expect(h.views.toggleOverview()).toBe(true)
    const action = find(h, 'wos-card-new')
    expect(action).not.toBe(old)
    expect(action).toHaveProperty('disabled', true)
    chord(h, 'Enter')
    h.views.setNewTerminalAvailable(true)
    lift(h, point)
    old.click()
    action.dispatchEvent(new FakeEvent('click', { detail: 1 }))
    expect(h.newTerminals).toBe(0)
    expect(overviewOpen(h)).toBe(true)
    action.click()
    expect(h.newTerminals).toBe(1)
    abort.abort()
    h.abort.abort()
  },
)
