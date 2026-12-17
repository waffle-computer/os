import { describe, expect, test } from 'bun:test'
import { DEFAULT_VIEWPORT, LayerKind, MAIN_OUTPUT, WmCommandKind } from '../../../src/wm'
import { FakeEvent, type FakeElement, type FakeEventInit } from './fake-dom'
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

function pointer(type: string, at: Point, time: number, init: FakeEventInit = {}): FakeEvent {
  return new FakeEvent(type, {
    pointerId: 7,
    pointerType: 'touch',
    clientX: at.x,
    clientY: at.y,
    timeStamp: time,
    ...init,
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

function escape(h: ViewHarness): { down: FakeEvent; up: FakeEvent } {
  const target = h.doc.activeElement ?? h.doc.body
  const down = new FakeEvent('keydown', { key: 'Escape', code: 'Escape' })
  target.dispatchEvent(down)
  const up = new FakeEvent('keyup', { key: 'Escape', code: 'Escape' })
  target.dispatchEvent(up)
  return { down, up }
}

/** Presses the handle and drags it to `to` without letting go. */
function holdHandle(h: ViewHarness, to: Point, init: FakeEventInit = {}): void {
  const handle = find(h, 'wos-home-handle')
  handle.dispatchEvent(pointer('pointerdown', { x: MID_X, y: HANDLE_Y }, 0, init))
  h.doc.body.dispatchEvent(pointer('pointermove', to, 500, init))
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
    step(h)
  }
  expect(h.clock.pending).toBe(0)
}

/** Advances the motion clock by one frame. */
function step(h: ViewHarness): void {
  h.time += 16
  h.clock.tick()
}

function visible(h: ViewHarness): string[] {
  const windows = Array.from(h.engine.frame.get().windows.values())
  return windows.filter((view) => view.visible).map((view) => view.id)
}

/** The overview is closed and `id` fills the screen alone, drawn as itself. */
function expectApp(h: ViewHarness, id: string): void {
  expect(overviewOpen(h)).toBe(false)
  expect(h.engine.focusedId).toBe(id)
  expect(visible(h)).toEqual([id])
  expect(h.frameOf(id).style.scale ?? '').toBe('')
}

/** A phone with motion on and the overview open at rest. */
function animatedOverview(...ids: string[]): ViewHarness {
  const h = phone(...ids)
  h.doc.defaultView.prefersReducedMotion = false
  h.views.toggleOverview()
  settle(h)
  return h
}

/** The vertical part of the card transform drawn for `id`. */
function cardY(h: ViewHarness, id: string): string | undefined {
  return h.frameOf(id).style.transform?.split(', ')[1]
}

/** Flicks card `id` up and lets go. */
function flick(h: ViewHarness, id: string): void {
  swipe(h, card(h, id), { x: MID_X, y: 400 }, { x: MID_X, y: 300 }, 100)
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
    expectApp(h, 't2')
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

  test('a cancelled drag past half the width keeps the front app', () => {
    const h = phone('t1', 't2')
    const handle = find(h, 'wos-home-handle')
    handle.dispatchEvent(pointer('pointerdown', { x: 60, y: HANDLE_Y }, 0))
    h.doc.body.dispatchEvent(pointer('pointermove', { x: 300, y: HANDLE_Y }, 300))
    h.doc.body.dispatchEvent(pointer('pointercancel', { x: 300, y: HANDLE_Y }, 400))
    expect(h.engine.focusedId).toBe('t2')
    expect(visible(h)).toEqual(['t2'])
    expect(h.frameOf('t2').style.transform ?? '').toBe('')
  })

  test('Escape abandons a handle drag and is consumed with its release', () => {
    const h = phone('t1', 't2')
    holdHandle(h, { x: MID_X, y: HANDLE_Y - 300 })
    expect(visible(h).toSorted()).toEqual(['t1', 't2'])
    const { down, up } = escape(h)
    expect(down.defaultPrevented).toBe(true)
    expect(up.defaultPrevented).toBe(true)
    expect(visible(h)).toEqual(['t2'])
    expect(h.frameOf('t2').style.scale ?? '').toBe('')
    // The finger lifting later decides nothing.
    h.doc.body.dispatchEvent(pointer('pointerup', { x: MID_X, y: HANDLE_Y - 300 }, 600))
    expect(overviewOpen(h)).toBe(false)
    expect(h.engine.focusedId).toBe('t2')
  })

  test('Escape that abandons a handle drag also ends a half-typed scope chord', () => {
    const h = phone('t1', 't2')
    const keys = h.views.keys(h.doc as unknown as Document)!
    const calls: string[] = []
    const node = keys.dispatcher.createNode({
      parent: keys.root,
      context: 'Scope',
      commands: {
        'test.chord': () => {
          calls.push('chord')
          return true
        },
      },
    })
    const element = h.doc.createElement('div')
    h.doc.body.append(element)
    keys.dispatcher.attachElement(node, element as unknown as HTMLElement)
    keys.addKeymap([{ keys: 'Mod+K Mod+C', command: 'test.chord', context: 'Scope' }])
    element.focus()
    element.dispatchEvent(new FakeEvent('keydown', { ctrlKey: true, key: 'k', code: 'KeyK' }))
    holdHandle(h, { x: MID_X, y: HANDLE_Y - 300 })
    expect(escape(h).down.defaultPrevented).toBe(true)
    element.dispatchEvent(new FakeEvent('keydown', { ctrlKey: true, key: 'c', code: 'KeyC' }))
    expect(calls).toEqual([])
  })

  test('losing window focus abandons a handle drag', () => {
    const h = phone('t1', 't2')
    holdHandle(h, { x: MID_X, y: HANDLE_Y - 300 })
    h.doc.defaultView.dispatchEvent(new FakeEvent('blur'))
    expect(visible(h)).toEqual(['t2'])
    expect(h.frameOf('t2').style.scale ?? '').toBe('')
    swipe(
      h,
      find(h, 'wos-home-handle'),
      { x: MID_X, y: HANDLE_Y },
      { x: MID_X, y: HANDLE_Y - 300 },
      1000,
    )
    expect(overviewOpen(h)).toBe(true)
  })

  test('a new press replaces one whose pointerup never came', () => {
    const h = phone('t1', 't2')
    holdHandle(h, { x: MID_X, y: HANDLE_Y - 100 })
    const handle = find(h, 'wos-home-handle')
    const next = { pointerId: 8 }
    handle.dispatchEvent(pointer('pointerdown', { x: MID_X, y: HANDLE_Y }, 1000, next))
    h.doc.body.dispatchEvent(pointer('pointermove', { x: MID_X, y: HANDLE_Y - 150 }, 1500, next))
    h.doc.body.dispatchEvent(pointer('pointermove', { x: MID_X, y: HANDLE_Y - 300 }, 2000, next))
    h.doc.body.dispatchEvent(pointer('pointerup', { x: MID_X, y: HANDLE_Y - 300 }, 2000, next))
    expect(overviewOpen(h)).toBe(true)
  })

  test('a mouse that moves with its button up lets go of the drag where it last was', () => {
    const h = phone('t1', 't2')
    const mouse = { pointerId: 1, pointerType: 'mouse', buttons: 1 }
    holdHandle(h, { x: MID_X, y: HANDLE_Y - 300 }, mouse)
    expect(overviewOpen(h)).toBe(false)
    h.doc.body.dispatchEvent(
      pointer('pointermove', { x: MID_X, y: HANDLE_Y }, 1500, { ...mouse, buttons: 0 }),
    )
    expect(overviewOpen(h)).toBe(true)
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

  test('Alt+Shift+O mid-swipe opens it without switching apps', () => {
    const h = phone('t1', 't2')
    const handle = find(h, 'wos-home-handle')
    handle.dispatchEvent(pointer('pointerdown', { x: 60, y: HANDLE_Y }, 0))
    h.doc.body.dispatchEvent(pointer('pointermove', { x: 300, y: HANDLE_Y }, 300))
    chord(h, 'KeyO')
    expect(overviewOpen(h)).toBe(true)
    expect(h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.recentIds[0]).toBe('t2')
    chord(h, 'KeyO')
    expect(h.engine.focusedId).toBe('t2')
  })

  test('Alt+Shift+O mid-drag on the strip still returns to the front app', () => {
    const h = phone('t1', 't2')
    h.views.toggleOverview()
    const strip = find(h, 'wos-overview')
    strip.dispatchEvent(pointer('pointerdown', { x: MID_X, y: 300 }, 0))
    h.doc.body.dispatchEvent(pointer('pointermove', { x: MID_X + 200, y: 300 }, 300))
    chord(h, 'KeyO')
    h.doc.body.dispatchEvent(pointer('pointerup', { x: MID_X + 200, y: 300 }, 400))
    expect(overviewOpen(h)).toBe(false)
    expect(h.engine.focusedId).toBe('t2')
  })

  test('the overview chord goes through the shell, which may clear its own layers first', () => {
    const h = phone('t1', 't2')
    const asked: boolean[] = []
    h.toggleOverview = () => {
      asked.push(true)
      return true
    }
    expect(chord(h, 'KeyO').defaultPrevented).toBe(true)
    expect(asked).toEqual([true])
    expect(overviewOpen(h)).toBe(false)
  })

  test('a lift abandoned mid-drag drops the card back', () => {
    const h = phone('t1', 't2')
    h.views.toggleOverview()
    card(h, 't1').dispatchEvent(pointer('pointerdown', { x: MID_X, y: 400 }, 0))
    h.doc.body.dispatchEvent(pointer('pointermove', { x: MID_X, y: 250 }, 300))
    expect(cardY(h, 't1')).not.toBe(cardY(h, 't2'))
    h.doc.body.dispatchEvent(pointer('pointercancel', { x: MID_X, y: 250 }, 300))
    expect(h.log.closes).toEqual([])
    expect(cardY(h, 't1')).toBe(cardY(h, 't2'))
  })

  test('a drag let go outside the strip never eats a later keyboard click', () => {
    const h = phone('t1', 't2')
    h.views.toggleOverview()
    const pan = (): void =>
      swipe(h, card(h, 't1'), { x: MID_X, y: 400 }, { x: MID_X + 40, y: 400 }, 200)
    pan()
    // The click a drag's own pointerup makes is eaten…
    card(h, 't1').dispatchEvent(new FakeEvent('click', { detail: 1 }))
    expect(overviewOpen(h)).toBe(true)
    pan()
    // …but one from the keyboard picks the card.
    card(h, 't1').click()
    expect(overviewOpen(h)).toBe(false)
    expect(h.engine.focusedId).toBe('t1')
  })

  test('only a drag takes the pointer, so a click still lands on the card it pressed', () => {
    const h = phone('t1', 't2')
    h.views.toggleOverview()
    const glass = find(h, 'wos-overview')
    const mouse = { pointerId: 1, pointerType: 'mouse', buttons: 1 }
    card(h, 't1').dispatchEvent(pointer('pointerdown', { x: 60, y: 400 }, 0, mouse))
    h.doc.body.dispatchEvent(pointer('pointermove', { x: 62, y: 400 }, 20, mouse))
    expect(glass.pointerCaptures).toEqual([])
    h.doc.body.dispatchEvent(pointer('pointermove', { x: 90, y: 400 }, 40, mouse))
    expect(glass.pointerCaptures).toEqual([1])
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
    step(h)
    const scale = Number(h.frameOf('t1').style.scale)
    expect(scale).toBeGreaterThan(0.6)
    expect(scale).toBeLessThan(1)
    settle(h)
    expect(overviewOpen(h)).toBe(false)
    expect(h.engine.focusedId).toBe('t1')
    expect(h.frameOf('t1').style.scale).toBe('')
  })

  test('a press on the glass catches the strip mid-zoom and keeps the overview', () => {
    const h = animatedOverview('t1', 't2')
    card(h, 't1').click()
    step(h)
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
    step(h)
    expect(h.engine.focusedId).toBe('t2')
    handle.dispatchEvent(pointer('pointerdown', { x: MID_X, y: HANDLE_Y }, 5000))
    h.doc.body.dispatchEvent(pointer('pointerup', { x: MID_X, y: HANDLE_Y }, 5050))
    settle(h)
    expect(h.engine.focusedId).toBe('t1')
    expect(visible(h)).toEqual(['t1'])
  })

  test('Escape mid-zoom returns to the front app and drops the pick', () => {
    const h = animatedOverview('t1', 't2')
    card(h, 't1').click()
    step(h)
    expect(escape(h).down.defaultPrevented).toBe(true)
    expect(overviewOpen(h)).toBe(false)
    settle(h)
    expectApp(h, 't2')
  })

  test('a card flicked just before the overview closes still closes its window', () => {
    const h = animatedOverview('t1', 't2')
    flick(h, 't1')
    escape(h)
    expect(overviewOpen(h)).toBe(false)
    settle(h)
    expect(h.log.closes).toEqual(['t1'])
    expect(h.engine.focusedId).toBe('t2')
  })

  test('cards that close while others still fly keep one animation loop', () => {
    const h = animatedOverview('t1', 't2', 't3')
    const flush = h.onEffect
    h.onEffect = (name) => {
      flush?.(name)
      if (name !== 'closeRequested') return
      h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: h.log.closes.at(-1)! }])
    }
    flick(h, 't1')
    for (let i = 0; i < 3; i++) {
      step(h)
    }
    flick(h, 't2')
    for (let i = 0; i < 600 && h.clock.pending > 0; i++) {
      step(h)
      expect(h.clock.pending).toBeLessThanOrEqual(1)
    }
    expect(h.log.closes).toEqual(['t1', 't2'])
    expect(h.engine.windowIds).toEqual(['t3'])
  })

  test('a fast flick in a short window never turns the cards inside out', () => {
    const h = createViews({ viewport: { ...MOBILE_VIEWPORT, height: 300 } })
    h.mount(addTerminal('t1'))
    h.mount(addTerminal('t2'))
    h.doc.defaultView.prefersReducedMotion = false
    swipe(h, find(h, 'wos-home-handle'), { x: MID_X, y: 290 }, { x: MID_X, y: 230 }, 3)
    expect(overviewOpen(h)).toBe(true)
    const scales: number[] = []
    for (let i = 0; i < 600 && h.clock.pending > 0; i++) {
      step(h)
      for (const id of ['t1', 't2']) {
        const scale = h.frameOf(id).style.scale
        scales.push(scale ? Number(scale) : 1)
      }
    }
    expect(Math.min(...scales)).toBeGreaterThanOrEqual(0.6)
    expect(Math.max(...scales)).toBeLessThanOrEqual(1)
  })

  test('a front card that lands after the overview closed is drawn back while its window stays', () => {
    const h = phone('t1')
    h.mount(addWayland('wl-1', { width: 300, height: 300 }))
    h.doc.defaultView.prefersReducedMotion = false
    h.views.toggleOverview()
    settle(h)
    flick(h, 'wl-1')
    escape(h)
    settle(h)
    // The client was asked to close and has not (yet): it is still the app in front.
    expect(h.log.closes).toEqual(['wl-1'])
    expectApp(h, 'wl-1')
    expect(h.frameOf('wl-1').style.transform ?? '').toBe('')
    expect(find(h, 'wos-wm').hasAttribute('data-wm-cards')).toBe(false)
  })

  test('a card that lands after the overview closed is drawn in place when it comes back', () => {
    const h = animatedOverview('t1', 't2')
    flick(h, 't1')
    escape(h)
    settle(h)
    expect(h.log.closes).toEqual(['t1'])
    swipe(h, find(h, 'wos-home-handle'), { x: 60, y: HANDLE_Y }, { x: 300, y: HANDLE_Y }, 1000)
    settle(h)
    expectApp(h, 't1')
    expect(h.frameOf('t1').style.transform ?? '').toBe('')
  })

  test('a card that lands in the overview stays out of it until the overview closes', () => {
    const h = animatedOverview('t1', 't2')
    flick(h, 't1')
    settle(h)
    expect(h.log.closes).toEqual(['t1'])
    expect(overviewOpen(h)).toBe(true)
    expect(cardY(h, 't1')).not.toBe(cardY(h, 't2'))
    escape(h)
    settle(h)
    h.views.toggleOverview()
    settle(h)
    expect(cardY(h, 't1')).toBe(cardY(h, 't2'))
  })

  test('a flicked card takes no focus until the overview closes without its window', () => {
    const h = animatedOverview('t1', 't2')
    flick(h, 't1')
    expect(card(h, 't1').inert).toBe(true)
    settle(h)
    // The window was asked to close and is slow to, or declined.
    expect(h.log.closes).toEqual(['t1'])
    expect(card(h, 't1').inert).toBe(true)
    expect(card(h, 't2').inert).toBe(false)
    escape(h)
    settle(h)
    h.views.toggleOverview()
    expect(card(h, 't1').inert).toBe(false)
  })

  test('returning from the overview skips a front card that was flicked away', () => {
    for (const leave of [
      (h: ViewHarness) => find(h, 'wos-overview').click(),
      (h: ViewHarness) => chord(h, 'KeyO'),
    ]) {
      const h = animatedOverview('t1', 't2')
      flick(h, 't2')
      leave(h)
      settle(h)
      expect(overviewOpen(h)).toBe(false)
      expect(h.engine.focusedId).toBe('t1')
      expect(h.log.closes).toEqual(['t2'])
    }
    const last = animatedOverview('t1')
    flick(last, 't1')
    find(last, 'wos-overview').click()
    expect(overviewOpen(last)).toBe(false)
    settle(last)
    expect(last.log.closes).toEqual(['t1'])
  })

  test('reopened while the front card still flies off, the overview focuses the next card', () => {
    const h = animatedOverview('t1', 't2')
    flick(h, 't2')
    escape(h)
    h.views.toggleOverview()
    expect(h.doc.activeElement).toBe(card(h, 't1'))
    settle(h)
    expect(h.log.closes).toEqual(['t2'])
    expect(overviewOpen(h)).toBe(true)
    // The strip rests on the card it focused.
    expect(h.frameOf('t1').style.transform).toMatch(/^translate\(0px, /)
  })

  test('a flicked card closes its window only once it is out of sight', () => {
    const h = animatedOverview('t1', 't2')
    flick(h, 't1')
    expect(h.log.closes).toEqual([])
    settle(h)
    expect(h.log.closes).toEqual(['t1'])
  })
})
