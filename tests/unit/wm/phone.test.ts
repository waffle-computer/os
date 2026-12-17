import { describe, expect, test } from 'bun:test'
import { DEFAULT_VIEWPORT, LayerKind, MAIN_OUTPUT, WmCommandKind } from '../../../src/wm'
import { FakeEvent, type FakeElement } from './fake-dom'
import { addTerminal, addWayland, createViews, MOBILE_VIEWPORT, type ViewHarness } from './harness'

const HANDLE_Y = MOBILE_VIEWPORT.height - 10
const MID_X = MOBILE_VIEWPORT.width / 2
const STEP_MS = 50

interface Point {
  readonly x: number
  readonly y: number
}

function phone(...ids: string[]): ViewHarness {
  const h = createViews({ viewport: MOBILE_VIEWPORT })
  for (const id of ids) h.mount(addTerminal(id))
  return h
}

function find(h: ViewHarness, className: string): FakeElement {
  return h.root.findFirst((el) => el.classList.contains(className))!
}

function card(h: ViewHarness, id: string): FakeElement {
  return find(h, 'wos-overview').findFirst((el) => el.dataset.cardId === id)!
}

function overviewOpen(h: ViewHarness): boolean {
  return h.engine.layers.some((layer) => layer.kind === LayerKind.Overview)
}

function pointer(type: string, at: Point, time: number): FakeEvent {
  return new FakeEvent(type, {
    pointerId: 7,
    pointerType: 'touch',
    clientX: at.x,
    clientY: at.y,
    timeStamp: time,
  })
}

/** Presses `target` at `from`, moves in even steps to `to` over `ms`, and lifts there. */
function swipe(h: ViewHarness, target: FakeElement, from: Point, to: Point, ms: number): void {
  let time = 1000
  target.dispatchEvent(pointer('pointerdown', from, time))
  const steps = Math.max(1, Math.round(ms / STEP_MS))
  for (let i = 1; i <= steps; i++) {
    const at = {
      x: from.x + ((to.x - from.x) * i) / steps,
      y: from.y + ((to.y - from.y) * i) / steps,
    }
    time += ms / steps
    h.doc.body.dispatchEvent(pointer('pointermove', at, time))
  }
  h.doc.body.dispatchEvent(pointer('pointerup', to, time))
}

function chord(h: ViewHarness, code: string): FakeEvent {
  const event = new FakeEvent('keydown', { altKey: true, shiftKey: true, code, key: 'O' })
  h.doc.body.dispatchEvent(event)
  h.doc.body.dispatchEvent(new FakeEvent('keyup', { altKey: true, shiftKey: true, code }))
  return event
}

/** Advances the motion clock until nothing is scheduled. */
function settle(h: ViewHarness): void {
  for (let i = 0; i < 600 && h.clock.pending > 0; i++) {
    h.time += 16
    h.clock.tick()
  }
  expect(h.clock.pending).toBe(0)
}

function visible(h: ViewHarness): string[] {
  const windows = Array.from(h.engine.frame.get().windows.values())
  return windows.filter((view) => view.visible).map((view) => view.id)
}

describe('Phone home handle', () => {
  test('sits under the app and only while there is an app to swipe', () => {
    const h = phone()
    const handle = find(h, 'wos-home-handle')
    expect(handle.hidden).toBe(true)
    h.mount(addTerminal('t1'))
    expect(handle.hidden).toBe(false)
    const app = h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.appRect!
    expect(handle.style.top).toBe(`${app.y + app.height}px`)
    expect(handle.style.width).toBe(`${app.width}px`)
    const desktop = createViews()
    desktop.mount(addTerminal('t1'))
    expect(find(desktop, 'wos-home-handle').hidden).toBe(true)
  })

  test('a slow drag past 28 % of the height opens the overview on the front card', () => {
    const h = phone('t1', 't2')
    const handle = find(h, 'wos-home-handle')
    swipe(h, handle, { x: MID_X, y: HANDLE_Y }, { x: MID_X, y: HANDLE_Y - 300 }, 1000)
    expect(overviewOpen(h)).toBe(true)
    expect(h.engine.interacting).toBe(false)
    expect(visible(h).toSorted()).toEqual(['t1', 't2'])
    const glass = find(h, 'wos-overview')
    expect(glass.hidden).toBe(false)
    expect(handle.hidden).toBe(true)
    expect(
      h.root.findFirst((el) => el.classList.contains('wos-wm'))!.hasAttribute('data-wm-overview'),
    ).toBe(true)
    for (const id of ['t1', 't2']) {
      expect(h.frameOf(id).inert).toBe(true)
      expect(h.frameOf(id).style.scale).toBe('0.6')
    }
    expect(h.doc.activeElement).toBe(card(h, 't2'))
    expect(card(h, 't1').attributes.get('aria-label')).toBe('t1')
  })

  test('a short drag springs back to the same app', () => {
    const h = phone('t1', 't2')
    swipe(
      h,
      find(h, 'wos-home-handle'),
      { x: MID_X, y: HANDLE_Y },
      { x: MID_X, y: HANDLE_Y - 60 },
      1000,
    )
    expect(overviewOpen(h)).toBe(false)
    expect(h.engine.focusedId).toBe('t2')
    expect(visible(h)).toEqual(['t2'])
    expect(h.frameOf('t2').style.scale ?? '').toBe('')
  })

  test('a drag right past half the width switches to the previous app', () => {
    const h = phone('t1', 't2')
    const handle = find(h, 'wos-home-handle')
    handle.dispatchEvent(pointer('pointerdown', { x: 60, y: HANDLE_Y }, 0))
    h.doc.body.dispatchEvent(pointer('pointermove', { x: 160, y: HANDLE_Y }, 300))
    // Mid-drag, the previous app is drawn to the left of the front one.
    expect(visible(h).toSorted()).toEqual(['t1', 't2'])
    expect(h.frameOf('t1').style.transform).toMatch(/^translate\(-/)
    h.doc.body.dispatchEvent(pointer('pointermove', { x: 300, y: HANDLE_Y }, 600))
    h.doc.body.dispatchEvent(pointer('pointerup', { x: 300, y: HANDLE_Y }, 1000))
    expect(h.engine.focusedId).toBe('t1')
    expect(visible(h)).toEqual(['t1'])
    expect(h.frameOf('t1').style.transform ?? '').toBe('')
  })

  test('presses at the screen edge belong to the browser', () => {
    const h = phone('t1', 't2')
    const handle = find(h, 'wos-home-handle')
    swipe(h, handle, { x: 10, y: HANDLE_Y }, { x: 10, y: HANDLE_Y - 400 }, 1000)
    expect(overviewOpen(h)).toBe(false)
  })
})

describe('Phone overview', () => {
  test('tapping a card focuses its app and closes the overview', () => {
    const h = phone('t1', 't2')
    expect(h.views.toggleOverview()).toBe(true)
    card(h, 't1').click()
    expect(overviewOpen(h)).toBe(false)
    expect(h.engine.focusedId).toBe('t1')
    expect(visible(h)).toEqual(['t1'])
    expect(h.frameOf('t1').inert).toBe(false)
    expect(h.frameOf('t1').style.scale).toBe('')
  })

  test('a card flicked up asks its window to close; the strip closes the gap', () => {
    const h = phone('t1')
    h.mount(addWayland('wl-1', { width: 300, height: 300 }))
    h.views.toggleOverview()
    const target = card(h, 'wl-1')
    swipe(h, target, { x: MID_X, y: 400 }, { x: MID_X, y: 300 }, 100)
    expect(h.log.closes).toEqual(['wl-1'])
    expect(overviewOpen(h)).toBe(true)
    h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: 'wl-1' }])
    h.engine.frame.flush()
    expect(card(h, 'wl-1')).toBeNull()
    expect(card(h, 't1')).not.toBeNull()
    expect(overviewOpen(h)).toBe(true)
  })

  test('a slow card lift that stays short drops back', () => {
    const h = phone('t1', 't2')
    h.views.toggleOverview()
    swipe(h, card(h, 't1'), { x: MID_X, y: 400 }, { x: MID_X, y: 360 }, 1000)
    expect(h.log.closes).toEqual([])
  })

  test('the + Term card opens a terminal over the app', () => {
    const h = phone('t1')
    h.views.toggleOverview()
    const newTerminal = find(h, 'wos-overview').findFirst(
      (el) => el.dataset.action === 'new-terminal',
    )!
    newTerminal.click()
    expect(h.newTerminals).toBe(1)
    expect(overviewOpen(h)).toBe(false)
  })

  test('tapping the glass returns to the front app', () => {
    const h = phone('t1', 't2')
    h.views.toggleOverview()
    find(h, 'wos-overview').click()
    expect(overviewOpen(h)).toBe(false)
    expect(h.engine.focusedId).toBe('t2')
  })

  test('Alt+Shift+O toggles it on a phone and passes through elsewhere', () => {
    const h = phone('t1', 't2')
    expect(chord(h, 'KeyO').defaultPrevented).toBe(true)
    expect(overviewOpen(h)).toBe(true)
    chord(h, 'KeyO')
    expect(overviewOpen(h)).toBe(false)
    expect(h.engine.focusedId).toBe('t2')
    const desktop = createViews()
    desktop.mount(addTerminal('t1'))
    expect(chord(desktop, 'KeyO').defaultPrevented).toBe(false)
  })

  test('leaving the phone puts every frame back', () => {
    const h = phone('t1', 't2')
    h.views.toggleOverview()
    h.engine.run([
      { kind: WmCommandKind.SetViewport, output: MAIN_OUTPUT, viewport: DEFAULT_VIEWPORT },
    ])
    h.engine.frame.flush()
    expect(overviewOpen(h)).toBe(false)
    expect(find(h, 'wos-overview').hidden).toBe(true)
    expect(find(h, 'wos-home-handle').hidden).toBe(true)
    for (const id of ['t1', 't2']) {
      expect(h.frameOf(id).inert).toBe(false)
      expect(h.frameOf(id).style.scale).toBe('')
      expect(h.frameOf(id).style.transform).toBe('')
    }
  })
})

describe('Phone motion', () => {
  test('a picked card zooms in first and focuses its app once the springs rest', () => {
    const h = phone('t1', 't2')
    h.doc.defaultView.prefersReducedMotion = false
    h.views.toggleOverview()
    expect(h.frameOf('t2').style.scale ?? '').toBe('')
    settle(h)
    expect(h.frameOf('t2').style.scale).toBe('0.6')
    card(h, 't1').click()
    expect(overviewOpen(h)).toBe(true)
    h.time += 16
    h.clock.tick()
    const scale = Number(h.frameOf('t1').style.scale)
    expect(scale).toBeGreaterThan(0.6)
    expect(scale).toBeLessThan(1)
    settle(h)
    expect(overviewOpen(h)).toBe(false)
    expect(h.engine.focusedId).toBe('t1')
    expect(h.frameOf('t1').style.scale).toBe('')
  })

  test('a press on the glass catches the strip mid-zoom and keeps the overview', () => {
    const h = phone('t1', 't2')
    h.doc.defaultView.prefersReducedMotion = false
    h.views.toggleOverview()
    settle(h)
    card(h, 't1').click()
    h.time += 16
    h.clock.tick()
    swipe(h, find(h, 'wos-overview'), { x: MID_X, y: 300 }, { x: MID_X - 30, y: 300 }, 200)
    settle(h)
    expect(overviewOpen(h)).toBe(true)
    expect(h.engine.focusedId).toBeNull()
    expect(h.frameOf('t1').style.scale).toBe('0.6')
  })

  test('a tap on the handle mid-switch finishes the switch', () => {
    const h = phone('t1', 't2')
    h.doc.defaultView.prefersReducedMotion = false
    const handle = find(h, 'wos-home-handle')
    swipe(h, handle, { x: 60, y: HANDLE_Y }, { x: 300, y: HANDLE_Y }, 1000)
    h.time += 16
    h.clock.tick()
    expect(h.engine.focusedId).toBe('t2')
    handle.dispatchEvent(pointer('pointerdown', { x: MID_X, y: HANDLE_Y }, 5000))
    h.doc.body.dispatchEvent(pointer('pointerup', { x: MID_X, y: HANDLE_Y }, 5050))
    settle(h)
    expect(h.engine.focusedId).toBe('t1')
    expect(visible(h)).toEqual(['t1'])
  })

  test('a flicked card closes its window only once it is out of sight', () => {
    const h = phone('t1', 't2')
    h.doc.defaultView.prefersReducedMotion = false
    h.views.toggleOverview()
    settle(h)
    swipe(h, card(h, 't1'), { x: MID_X, y: 400 }, { x: MID_X, y: 300 }, 100)
    expect(h.log.closes).toEqual([])
    settle(h)
    expect(h.log.closes).toEqual(['t1'])
  })
})
