import { expect, test } from 'bun:test'
import { fitViewport } from '../../src/ui/viewport'
import { FakeDocument, FakeElement, FakeEvent, FakeWindow } from './wm/fake-dom'
import { ManualClock } from './wm/harness'

const TRAVEL = '--wos-keyboard-travel'

function phone() {
  const doc = new FakeDocument()
  const view = doc.defaultView
  const viewport = Object.assign(new FakeWindow(), { height: 480, offsetTop: 12, scale: 1 })
  const clock = new ManualClock()
  Object.assign(view, {
    HTMLElement: FakeElement,
    visualViewport: viewport,
    prefersReducedMotion: false,
    performance: { now: () => 0 },
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      clock.requestFrame(() => callback(16)),
    cancelAnimationFrame: (handle: number) => clock.cancelFrame(handle),
  })
  const main = doc.createElement('main')
  const stage = doc.createElement('div')
  const touchKeys = doc.createElement('div')
  const input = doc.createElement('textarea')
  main.style.top = '8px'
  main.style.maxHeight = '800px'
  touchKeys.style.setProperty(TRAVEL, '3px')
  Object.assign(doc.documentElement, { clientHeight: 800 })
  Object.defineProperty(main, 'clientHeight', {
    configurable: true,
    get: () => Number.parseInt(main.style.maxHeight!, 10),
  })
  Object.assign(input, { matches: () => true })
  stage.append(input)
  main.append(stage, touchKeys)
  doc.body.append(main)
  input.focus()
  const elements = { main, stage, touchKeys } as unknown as Parameters<typeof fitViewport>[0]
  return { doc, view, clock, viewport, elements, main, stage, touchKeys, input }
}

test('abort cancels keyboard travel and queued focus fitting on the owning document', () => {
  const { doc, view, clock, viewport, elements, main, stage, touchKeys, input } = phone()
  const binding = new AbortController()
  const fits: string[] = []
  fitViewport(
    elements,
    () => fits.push(main.style.maxHeight!),
    () => true,
    binding.signal,
  )
  expect(fits).toEqual(['480px'])
  expect(main.style.top).toBe('12px')
  expect(stage.style.getPropertyValue(TRAVEL)).toBe('320px')
  expect(touchKeys.style.getPropertyValue(TRAVEL)).toBe('320px')
  input.dispatchEvent(new FakeEvent('focusout'))
  input.dispatchEvent(new FakeEvent('focusin'))
  expect(clock.pending).toBe(2)
  binding.abort()
  expect(clock.pending).toBe(0)
  expect(main.style.top).toBe('8px')
  expect(main.style.maxHeight).toBe('800px')
  expect(stage.style.getPropertyValue(TRAVEL)).toBe('')
  expect(touchKeys.style.getPropertyValue(TRAVEL)).toBe('3px')
  expect(viewport.listenerCount('resize')).toBe(0)
  expect(viewport.listenerCount('scroll')).toBe(0)
  expect(view.listenerCount('resize')).toBe(0)
  expect(doc.body.listenerCount('focusin')).toBe(0)
  expect(doc.body.listenerCount('focusout')).toBe(0)

  const next = new AbortController()
  viewport.height = 460
  fitViewport(
    elements,
    () => fits.push(main.style.maxHeight!),
    () => true,
    next.signal,
  )
  input.blur()
  input.dispatchEvent(new FakeEvent('focusout'))
  clock.tick()
  expect(fits).toEqual(['480px', '460px', '800px'])
  expect(clock.pending).toBe(0)
  next.abort()
})

test('a fit that detaches its binding cannot start travel or overwrite the next fit', () => {
  const { clock, viewport, elements, main, stage } = phone()
  const first = new AbortController()
  const next = new AbortController()
  const replace = () => {
    first.abort()
    viewport.height = 400
    fitViewport(
      elements,
      () => {},
      () => true,
      next.signal,
    )
  }
  fitViewport(elements, replace, () => true, first.signal)
  expect(main.style.maxHeight).toBe('400px')
  expect(stage.style.getPropertyValue(TRAVEL)).toBe('400px')
  expect(clock.pending).toBe(1)
  next.abort()
  expect(clock.pending).toBe(0)
})

test('the resize fallback follows only the bound window until abort', () => {
  const { view, elements } = phone()
  Object.assign(view, { visualViewport: null })
  const binding = new AbortController()
  let fits = 0
  fitViewport(
    elements,
    () => fits++,
    () => true,
    binding.signal,
  )
  view.dispatchEvent(new FakeEvent('resize'))
  binding.abort()
  view.dispatchEvent(new FakeEvent('resize'))
  expect(fits).toBe(1)
  expect(view.listenerCount('resize')).toBe(0)
})

test('skips main.clientHeight reads when no keyboard is open and keeps delta when open', () => {
  const { elements, main, input, stage, viewport } = phone()
  let heightReads = 0
  Object.defineProperty(main, 'clientHeight', {
    get: () => {
      heightReads++
      return Number.parseInt(main.style.maxHeight!, 10)
    },
  })
  input.blur()
  const binding = new AbortController()
  let fits = 0
  fitViewport(
    elements,
    () => fits++,
    () => true,
    binding.signal,
  )
  expect(fits).toBe(1)
  expect(heightReads).toBe(0)

  viewport.dispatchEvent(new FakeEvent('resize'))
  expect(fits).toBe(2)
  expect(heightReads).toBe(0)

  input.focus()
  viewport.dispatchEvent(new FakeEvent('resize'))
  expect(fits).toBe(3)
  expect(heightReads).toBe(2)
  expect(stage.style.getPropertyValue(TRAVEL)).toBe('320px')
  binding.abort()
})

test('fitting stays active when the stage stops using mobile keyboard travel', () => {
  const { main, stage, viewport, elements, clock } = phone()
  const binding = new AbortController()
  let mobile = false
  fitViewport(
    elements,
    () => {},
    () => mobile,
    binding.signal,
  )
  expect(main.style.maxHeight).toBe('480px')
  expect(clock.pending).toBe(0)
  mobile = true
  viewport.height = 400
  viewport.dispatchEvent(new FakeEvent('resize'))
  expect(stage.style.getPropertyValue(TRAVEL)).toBe('80px')
  mobile = false
  clock.tick()
  expect(stage.style.getPropertyValue(TRAVEL)).toBe('')
  expect(clock.pending).toBe(0)
  expect(main.style.maxHeight).toBe('400px')
  binding.abort()
})
