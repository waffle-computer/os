import { describe, expect, test } from 'bun:test'
import { CardLook, PickerMotion, WmCommandKind } from '../../../src/wm'
import { FakeEvent, type FakeElement } from './fake-dom'
import { MID_X, pointer } from './phone-harness'
import { picker } from './picker-harness'

const middle = { x: MID_X, y: 400 }
const edge = { x: 1, y: 400 }
const above = { x: MID_X, y: 300 }

function x(el: FakeElement): number {
  const { scale, transform } = el.style
  if (!transform) return 0
  return Number(scale) * Number.parseFloat(transform.slice('translate('.length))
}

test('the same card receives a new title but no updates from spring ticks', () => {
  const h = picker()
  const initial = h.updates.slice()
  const button = h.card('one')
  h.settle()
  expect(h.updates).toEqual(initial)
  const title = '<i>Hello</i>'
  h.run([{ kind: WmCommandKind.UpdateWindow, id: 'one', title }])
  expect(h.card('one')).toBe(button)
  expect(button.attributes.get('aria-label')).toBe(title)
  expect(h.updates).toEqual(initial.concat(title))
  h.run([{ kind: WmCommandKind.RemoveWindow, id: 'one' }])
  expect(h.disposed).toEqual(['one'])
  h.abort.abort()
  expect(h.disposed.toSorted()).toEqual(['chooser', 'one', 'three', 'two'])
  h.action.click()
  expect(h.activated).toHaveLength(0)
})

test('a nested chooser tap activates once, keyboard activation still works after cancellation', () => {
  const h = picker()
  h.settle()
  const button = h.action.parentElement!
  expect(button.attributes.get('aria-label')).toBe('Choose an app')
  expect(h.action.textContent).toBe('Choose an app')
  h.focus(button)
  h.settle()
  expect(x(button)).toBe(0)
  h.action.dispatchEvent(pointer('pointerdown', middle, 0))
  h.action.dispatchEvent(pointer('pointerup', middle, 100))
  h.action.dispatchEvent(new FakeEvent('click', { detail: 1 }))
  expect(h.activated).toHaveLength(1)
  expect(h.engine.layers).toHaveLength(0)
  h.views.toggleOverview()
  h.settle()
  h.focus(button)
  h.settle()
  h.action.dispatchEvent(pointer('pointerdown', middle, 500))
  h.doc.defaultView.runTimers()
  h.step()
  expect(h.action.parentElement!.hasAttribute('data-wm-raised')).toBe(false)
  h.action.dispatchEvent(pointer('pointermove', above, 550))
  h.action.click()
  expect(h.escape().down.defaultPrevented).toBe(true)
  h.action.dispatchEvent(pointer('pointerup', above, 600))
  h.action.dispatchEvent(new FakeEvent('click', { detail: 1 }))
  expect(h.activated).toHaveLength(1)
  expect(h.log.closes).toEqual([])
  expect(h.engine.windowIds).toEqual(['one', 'two', 'three'])
  button.click()
  expect(h.activated).toHaveLength(2)
  expect(h.engine.layers).toHaveLength(0)
  expect(h.sent.filter(({ kind }) => kind === WmCommandKind.DismissLayer)).toHaveLength(2)
  h.abort.abort()
  h.activated[0]!.newTerminal()
  expect(h.launches).toBe(0)
})

test('leaving phone layout retires the chooser and its launch action', () => {
  const h = picker({ motion: PickerMotion.Instant })
  const first = h.action.parentElement!
  h.action.click()
  h.resize(1000, 800)
  expect(h.disposed.toSorted()).toEqual(['chooser', 'one', 'three', 'two'])
  h.resize(390, 844)
  h.views.toggleOverview()
  expect(h.action.parentElement).not.toBe(first)
  first.click()
  h.activated[0]!.newTerminal()
  expect(h.launches).toBe(0)
  expect(h.activated).toHaveLength(1)
  h.action.click()
  expect(h.activated).toHaveLength(2)
})

test('a new press catches a settling card at its drawn position and pans one to one', () => {
  const h = picker()
  h.settle()
  const button = h.card('two')
  expect(x(button)).toBeCloseTo(-326)
  const icon = button.children[0]!
  icon.click()
  h.step()
  const caught = x(button)
  expect(caught).toBeGreaterThan(-326)
  expect(caught).toBeLessThan(0)
  icon.dispatchEvent(pointer('pointerdown', middle, 0))
  h.step()
  expect(x(button)).toBeCloseTo(caught)
  icon.dispatchEvent(pointer('pointermove', { ...middle, x: MID_X + 15 }, 50))
  expect(x(button)).toBeCloseTo(caught + 15)
  icon.dispatchEvent(pointer('pointercancel', middle, 100))
  h.settle()
  expect(h.engine.layers).toHaveLength(1)
  expect(h.engine.focusedId).toBeNull()
  expect(h.doc.activeElement).toBe(h.card('three'))
  expect(h.activated).toHaveLength(0)
  icon.click()
  h.settle()
  expect(h.engine.focusedId).toBe('two')
  expect(h.engine.layers).toHaveLength(0)
})

test('resizing through a tucked pitch of five falls back, then restores the override', () => {
  const h = picker({ look: CardLook.Stacked, gapPx: -245 })
  h.settle()
  const next = h.action.parentElement!
  expect(x(next)).toBeCloseTo(75)
  h.resize(320, 568)
  expect(x(next)).toBeCloseTo(242)
  expect(x(h.card('one'))).toBeLessThan(x(h.card('two')))
  h.resize(390, 844)
  expect(x(next)).toBeCloseTo(75)
})

for (const [width, height, fitted] of [
  [320, 568, 294],
  [375, 667, 352],
] as const) {
  test(`a chooser launch at ${width} keeps its pitch and scale when the keyboard rises`, () => {
    const h = picker({ launch: true, width, height })
    h.settle()
    const target = h.action.parentElement!
    const from = x(target)
    h.action.click()
    const frame = h.frame('launched')
    expect(h.launches).toBe(1)
    expect(h.engine.focusedId).toBe('launched')
    expect(x(frame)).toBeCloseTo(from)
    h.step()
    const { scale, transform } = frame.style
    expect(x(frame)).toBeLessThan(from)
    expect(x(frame)).toBeGreaterThan(0)
    h.resize(width, fitted - 50)
    expect(frame.style.transform).toBe(transform)
    expect(frame.style.scale).toBe(scale)
    const applied = h.applied
    h.settle()
    expect(h.applied).toBeGreaterThan(applied)
    expect(frame.style.scale).toBe('')
    expect(frame.hidden).toBe(false)
  })
}

const cases = [
  { motion: PickerMotion.System, reduced: false },
  { motion: PickerMotion.System, reduced: true },
  { motion: PickerMotion.Instant, reduced: false },
]

describe.each(cases)('Picker motion $motion, reduced $reduced', (options) => {
  test('a launch from the action follows the selected motion policy', () => {
    const h = picker({ ...options, launch: true })
    h.settle()
    h.action.click()
    const instant = options.reduced || options.motion === PickerMotion.Instant
    expect(h.engine.focusedId).toBe('launched')
    expect(h.engine.layers).toHaveLength(0)
    expect(x(h.frame('launched')) === 0).toBe(instant)
    expect(h.frame('launched').animations).toHaveLength(0)
    expect(h.clock.pending === 0).toBe(instant)
    h.settle()
    expect(x(h.frame('launched'))).toBe(0)
    expect(h.frame('launched').hidden).toBe(false)
    expect(h.launches).toBe(1)
  })

  test('focus pans the strip and a flick of the nested card closes only its window', () => {
    const h = picker(options)
    const instant = options.reduced || options.motion === PickerMotion.Instant
    expect(h.clock.pending === 0).toBe(instant)
    h.settle()
    const button = h.card('two')
    h.focus(button)
    expect(x(button) === 0).toBe(instant)
    h.settle()
    expect(x(button)).toBe(0)
    expect(h.doc.activeElement).toBe(button)
    const icon = button.children[0]!
    icon.dispatchEvent(pointer('pointerdown', middle, 0))
    icon.dispatchEvent(pointer('pointermove', above, 80))
    icon.dispatchEvent(pointer('pointerup', above, 100))
    expect(h.log.closes.length === 1).toBe(instant)
    h.settle()
    expect(h.log.closes).toEqual(['two'])
    expect(h.activated).toHaveLength(0)
  })

  test('edge scroll is provisional until drop, with focus kept across reorder', () => {
    const ids = Array.from({ length: 8 }, (_, i) => String(i))
    const h = picker({ ...options, ids })
    h.settle()
    const held = h.card('7')
    const icon = held.children[0]!
    const move = () => {
      icon.dispatchEvent(pointer('pointerdown', middle, 0))
      h.doc.defaultView.runTimers()
      h.step()
      h.step()
      expect(held.hasAttribute('data-wm-raised')).toBe(true)
      icon.dispatchEvent(pointer('pointermove', edge, 500))
      h.settle()
      expect(x(held)).toBeCloseTo(edge.x - MID_X)
      expect(h.engine.windowIds).toEqual(ids)
    }
    move()
    expect(h.escape().down.defaultPrevented).toBe(true)
    h.settle()
    expect(x(held)).toBe(0)
    move()
    icon.dispatchEvent(pointer('pointerup', edge, 2000))
    h.settle()
    expect(h.engine.windowIds).toEqual(['7'].concat(ids.slice(0, -1)))
    expect(h.sent.filter(({ kind }) => kind === WmCommandKind.Place)).toHaveLength(1)
    expect(h.doc.activeElement).toBe(held)
    expect(h.engine.layers).toHaveLength(1)
    expect(h.activated).toHaveLength(0)
  })
})
