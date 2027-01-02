import { expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  DEFAULT_WORKSPACE,
  LayerKind,
  LayoutMode,
  MAIN_OUTPUT,
  SplitAxis,
  WindowStateKey,
  WmCommandKind as Cmd,
  type WmCommand,
} from '../../../src/wm'
import { defaultWindowParts } from '../../../src/wm/defaults'
import { FakeEvent, type FakeElement, type FakeEventInit } from './fake-dom'
import {
  addTerminal,
  addWayland,
  clearLog,
  createViews,
  fakeFooter,
  MOBILE_VIEWPORT,
  rectOf,
  type ViewHarness,
} from './harness'

const focus = (id: string): WmCommand => ({ kind: Cmd.Focus, id })
const output = (h: ViewHarness) => h.engine.frame.get().outputs.get(MAIN_OUTPUT)!
const layer = (h: ViewHarness) => h.root.children[0]!
const client = (h: ViewHarness) => h.frameOf(h.engine.focusedId!).querySelector('canvas')!
const settle = (h: ViewHarness) => h.doc.defaultView.runTimers()
const launcher: WmCommand = {
  kind: Cmd.OpenLayer,
  layer: {
    id: 'search',
    kind: LayerKind.Launcher,
    parentId: null,
    connectionGen: null,
    holdsFocus: true,
    dismissOnEscape: true,
    dismissOnOutside: true,
  },
}

function run(h: ViewHarness, ...commands: WmCommand[]) {
  h.engine.run(commands)
  h.engine.frame.flush()
}

function open(viewport = DEFAULT_VIEWPORT) {
  const h = createViews({ layout: LayoutMode.Scrolling, viewport })
  h.mount(addTerminal('a'))
  for (const id of ['b', 'c', 'd']) h.mount(addWayland(id, { width: 400, height: 300 }))
  run(h, focus('a'))
  clearLog(h.log)
  return h
}

function wheel(node: FakeElement, init: FakeEventInit) {
  const event = new FakeEvent('wheel', init)
  node.dispatchEvent(event)
  return event
}

function scroll(h: ViewHarness, left: number) {
  layer(h).scrollLeft = left
  layer(h).dispatchEvent(new FakeEvent('scroll', { bubbles: false }))
}

function end(h: ViewHarness) {
  layer(h).dispatchEvent(new FakeEvent('scrollend', { bubbles: false }))
}

/** Apply instant writes immediately and let the test advance smooth scrolling by hand. */
function manualSlides(h: ViewHarness) {
  h.doc.defaultView.prefersReducedMotion = false
  const strip = layer(h)
  const scrollTo = strip.scrollTo.bind(strip)
  const writes: number[] = []
  strip.scrollTo = (options) => {
    writes.push(options.left!)
    if (options.behavior === 'instant') scrollTo(options)
  }
  return writes
}

function expectColumn(h: ViewHarness, id: string) {
  expect(h.engine.focusedId).toBe(id)
  expect(output(h).activeId).toBe(id)
  expect(layer(h).scrollLeft).toBe(output(h).scrollLeft!)
  const origin = rectOf(h, id)!.x - layer(h).scrollLeft
  expect(h.views.placeOf(id)!.atRest.x).toBe(origin)
  expect(h.frameOf(id).classList.contains('is-focused')).toBe(true)
}

test('a wheel burst moves the live strip and commits just one focus when the coast ends', () => {
  const h = open()
  const initial = h.engine.frame.get()
  for (const deltaX of [100, 250, 350, 70]) {
    const event = wheel(client(h), { deltaX })
    expect(event.defaultPrevented).toBe(true)
    // Instant scroll writes can produce scrollend between two wheel events.
    end(h)
    expect(h.engine.frame.get()).toBe(initial)
    expect(h.log.configures).toEqual([])
  }
  expect(layer(h).scrollLeft).toBe(770)
  expect(settle(h)).toBe(1)
  expectColumn(h, 'c')
  expect(h.log.focusChanged).toEqual(['c'])
  expect(h.engine.windowIds).toEqual(['a', 'b', 'c', 'd'])
  expect(layer(h).scrollBehavior).toBe('instant')
  end(h)
  expect(settle(h)).toBe(0)
  expect(h.log.focusRefreshed).toEqual([])
})

test('short strokes step from the last focus, reverse and stop at both ends', () => {
  const h = open()
  for (const [deltaX, id] of [
    [5, 'a'],
    [90, 'b'],
    [90, 'c'],
    [-90, 'b'],
    [2500, 'd'],
    [90, 'd'],
    [-2500, 'a'],
    [-90, 'a'],
  ] as const) {
    wheel(client(h), { deltaX })
    settle(h)
    expectColumn(h, id)
  }
  expect(h.log.focusChanged).toEqual(['b', 'c', 'b', 'd', 'a'])
})

test('a second stroke can catch a slide before it has reached the previous column', () => {
  const h = open()
  manualSlides(h)
  const strip = layer(h)
  for (const id of ['b', 'c']) {
    wheel(client(h), { deltaX: 90 })
    settle(h)
    expect(h.engine.focusedId).toBe(id)
    expect(strip.scrollLeft).toBeLessThan(output(h).scrollLeft!)
    expect(h.views.placeOf(id)!.atRest.x).toBe(rectOf(h, id)!.x - output(h).scrollLeft!)
    end(h)
  }
  expect(strip.scrollLeft).toBe(180)
  scroll(h, output(h).scrollLeft!)
  end(h)
  expectColumn(h, 'c')
  expect(settle(h)).toBe(0)
})

test('a gap between frames of a smooth snap never issues a second scroll', () => {
  const h = open()
  const writes = manualSlides(h)
  wheel(client(h), { deltaX: 90 })
  settle(h)
  const target = output(h).scrollLeft!
  expect(writes).toEqual([90, target])
  scroll(h, 150)
  settle(h)
  expect(writes).toEqual([90, target])
  scroll(h, target)
  end(h)
  expectColumn(h, 'b')
  expect(h.log.focusChanged).toEqual(['b'])
})

/** Slides from the first column towards the second, with a browser that reports scroll ends. */
function openSliding() {
  const h = open()
  const writes = manualSlides(h)
  Object.assign(layer(h), { onscrollend: null })
  run(h, focus('b'))
  return { h, writes, target: output(h).scrollLeft! }
}

test.each(['scroll', 'scrollend'])(
  'a jump during a slide settles like a pan, %s first',
  (first) => {
    const { h, writes } = openSliding()
    scroll(h, 150)
    // One jump can be all there is to hear of, in either order.
    layer(h).scrollLeft = 1200
    if (first === 'scrollend') end(h)
    scroll(h, 1200)
    if (first === 'scroll') end(h)
    settle(h)
    expect(h.log.focusChanged).toEqual(['b', 'd'])
    expect(writes.at(-1)).toBe(output(h).scrollLeft!)
    scroll(h, writes.at(-1)!)
    end(h)
    expectColumn(h, 'd')
    expect(settle(h)).toBe(0)
  },
)

test('a jump right after a slide arrived settles like a pan when its end comes first', () => {
  const { h, target } = openSliding()
  scroll(h, target)
  layer(h).scrollLeft = 1200
  end(h)
  scroll(h, 1200)
  settle(h)
  expect(h.log.focusChanged).toEqual(['b', 'd'])
})

test('a jump before the first frame of a slide is not part of it', () => {
  const { h } = openSliding()
  layer(h).scrollLeft = 1200
  end(h)
  settle(h)
  expect(h.engine.focusedId).toBe('d')
})

test('a slide that stops short is finished, with or without an event', () => {
  for (const heard of [true, false]) {
    const { h, writes, target } = openSliding()
    scroll(h, 150)
    if (heard) {
      end(h)
      // WebKit can send the last scroll after its end.
      scroll(h, 150)
    }
    settle(h)
    if (!heard) settle(h)
    expect(writes).toEqual([target, target])
    expectColumn(h, 'b')
    expect(settle(h)).toBe(0)
    expect(h.log.focusChanged).toEqual(['b'])
  }
})

test('a slide that stopped behind a layer is finished once the layer closes', () => {
  const { h, target } = openSliding()
  scroll(h, 150)
  run(h, launcher)
  settle(h)
  expect(layer(h).scrollLeft).toBe(150)
  run(h, { kind: Cmd.LayerEscape })
  scroll(h, target)
  expectColumn(h, 'b')
})

test.each(['scroll', 'scrollend'])('a jump behind a layer is put right, %s first', (first) => {
  const { h, writes, target } = openSliding()
  scroll(h, 150)
  layer(h).scrollLeft = 1200
  run(h, launcher)
  if (first === 'scrollend') end(h)
  scroll(h, 1200)
  if (first === 'scroll') end(h)
  settle(h)
  // Nothing moves behind the layer.
  expect(layer(h).scrollLeft).toBe(1200)
  run(h, { kind: Cmd.LayerEscape })
  expect(writes).toEqual([target, target])
  // The jump's own events can still be on their way.
  end(h)
  scroll(h, 1200)
  scroll(h, target)
  end(h)
  expectColumn(h, 'b')
  expect(h.log.focusChanged.filter(Boolean)).toEqual(['b', 'b'])
  expect(settle(h)).toBe(0)
})

test('a pan that goes on behind a layer does not choose a column', () => {
  const h = open()
  Object.assign(layer(h), { onscrollend: null })
  scroll(h, 900)
  run(h, launcher)
  scroll(h, 1200)
  end(h)
  run(h, { kind: Cmd.LayerEscape })
  expectColumn(h, 'a')
  expect(settle(h)).toBe(0)
})

test('a window that closes behind a layer leaves the front one in view', () => {
  for (const closed of [['c'], ['a'], ['a', 'd']]) {
    const { h } = openSliding()
    h.doc.defaultView.prefersReducedMotion = true
    layer(h).scrollLeft = 1200
    run(h, launcher)
    scroll(h, 1200)
    end(h)
    run(h, ...closed.map((id): WmCommand => ({ kind: Cmd.RemoveWindow, id })))
    scroll(h, 700)
    end(h)
    run(h, { kind: Cmd.LayerEscape })
    expectColumn(h, 'b')
  }
})

test('a jump while an app has the pointer locked is taken back', () => {
  const { h } = openSliding()
  scroll(h, 150)
  h.doc.pointerLockElement = client(h)
  scroll(h, 1200)
  end(h)
  settle(h)
  expectColumn(h, 'b')
  expect(h.log.focusChanged).toEqual(['b'])
})

test('a slide that turns, rounds, overshoots or gets a new width keeps its destination', () => {
  const { h, writes, target } = openSliding()
  scroll(h, 150)
  run(h, focus('a'))
  // Firefox goes on for a few frames before it turns.
  for (const left of [170, 196, 196, 180, 90]) scroll(h, left)
  end(h)
  run(h, focus('b'))
  for (const left of [89.6, 89.6, 120]) scroll(h, left)
  run(h, { kind: Cmd.Size, id: 'b', axis: SplitAxis.Horizontal, delta: 1 })
  const wider = output(h).scrollLeft!
  expect(wider).not.toBe(target)
  for (const left of [140, wider + 6, wider + 2, wider]) scroll(h, left)
  end(h)
  expectColumn(h, 'b')
  expect(writes).toEqual([target, 0, target, wider])
  expect(h.log.focusChanged).toEqual(['b', 'a', 'b'])
  expect(settle(h)).toBe(0)
})

test('pressing a moving title freezes the strip at the grip and resumes on release', () => {
  const h = open()
  const writes = manualSlides(h)
  wheel(client(h), { deltaX: 90 })
  settle(h)
  const target = output(h).scrollLeft!
  scroll(h, 150)
  const title = h.part('b', 'wos-win-bar')
  const grip = { pointerType: 'mouse', clientX: 600, clientY: 28 }
  title.dispatchEvent(new FakeEvent('pointerdown', { ...grip, buttons: 1 }))
  expect(writes).toEqual([90, target, 150])
  end(h)
  expect(layer(h).scrollLeft).toBe(150)
  title.dispatchEvent(new FakeEvent('pointerup', grip))
  expect(writes).toEqual([90, target, 150, target])
  scroll(h, target)
  end(h)
  expectColumn(h, 'b')
})

test.each([false, true])(
  'the browser takes a touch mid-snap and pans the desktop = %o',
  (sideways) => {
    const h = open()
    const writes = manualSlides(h)
    Object.assign(layer(h), { onscrollend: null })
    wheel(client(h), { deltaX: 90 })
    settle(h)
    scroll(h, 150)
    const app = client(h)
    const touch = { pointerType: 'touch', clientX: 600, clientY: 120 }
    app.dispatchEvent(new FakeEvent('pointerdown', { ...touch, buttons: 1 }))
    app.dispatchEvent(new FakeEvent('pointercancel', touch))
    // An end from the interrupted slide can arrive before the browser's first pan.
    end(h)
    expect(h.engine.focusedId).toBe('b')
    // A queued scroll notification at the grip is not new horizontal motion either.
    scroll(h, 150)
    end(h)
    expect(h.engine.focusedId).toBe('b')
    if (sideways) scroll(h, 900)
    settle(h)
    if (sideways) {
      expect(layer(h).scrollLeft).toBe(900)
      end(h)
    }
    expect(writes.at(-1)).toBe(output(h).scrollLeft!)
    scroll(h, writes.at(-1)!)
    end(h)
    expectColumn(h, sideways ? 'c' : 'b')
  },
)

test('uneven widths, safe insets and minimized windows use the same targets as keyboard focus', () => {
  const h = open({ ...DEFAULT_VIEWPORT, width: 1321, safeLeft: 30, safeRight: 80 })
  run(
    h,
    { kind: Cmd.Size, id: 'a', axis: SplitAxis.Horizontal, delta: -1 },
    { kind: Cmd.Size, id: 'c', axis: SplitAxis.Horizontal, delta: 1 },
    { kind: Cmd.ToggleState, id: 'b', state: WindowStateKey.Minimized },
    { kind: Cmd.FocusAdjacent, delta: 1 },
  )
  const centered = layer(h).scrollLeft
  expectColumn(h, 'c')
  run(h, focus('a'))
  wheel(client(h), { deltaX: centered + 40 })
  settle(h)
  expectColumn(h, 'c')
  expect(layer(h).scrollLeft).toBe(centered)
  run(h, { kind: Cmd.FocusAdjacent, delta: 1 })
  expectColumn(h, 'd')
  expect(h.engine.frame.get().windows.get('b')!.minimized).toBe(true)
})

test.each([true, false])('native panning settles with scrollend available = %o', (supported) => {
  const h = open()
  if (supported) Object.assign(layer(h), { onscrollend: null })
  scroll(h, 280)
  settle(h)
  if (supported) {
    expect(h.engine.focusedId).toBe('a')
    end(h)
  }
  expectColumn(h, 'b')
  scroll(h, layer(h).scrollLeft - 15)
  if (supported) end(h)
  else settle(h)
  expectColumn(h, 'b')
  expect(h.log.focusChanged).toEqual(['b'])
})

test('wheel ownership separates the desktop from client scrolling and browser zoom', () => {
  const h = open()
  const app = client(h)
  const received: number[] = []
  app.addEventListener('wheel', (event) => received.push(event.deltaY))
  wheel(app, { deltaY: 100 })
  wheel(app, { deltaY: 90, deltaX: 2 })
  wheel(app, { deltaX: 50, deltaY: 1, ctrlKey: true })
  wheel(app, { deltaX: 80, deltaY: 3, metaKey: true })
  expect(settle(h)).toBe(0)
  expectColumn(h, 'a')
  wheel(app, { deltaY: 3, deltaMode: 1, shiftKey: true })
  expect(layer(h).scrollLeft).toBe(48)
  settle(h)
  expectColumn(h, 'b')
  wheel(h.part('b', 'wos-win-bar'), { deltaY: 100 })
  settle(h)
  expectColumn(h, 'c')
  wheel(h.root, { deltaX: -1, deltaMode: 2 })
  settle(h)
  expectColumn(h, 'a')
  expect(received).toEqual([100, 90, 1, 3])
})

test('new keyboard focus wins over an unfinished wheel burst and its late scrollend', () => {
  const h = open()
  wheel(client(h), { deltaX: 900 })
  h.doc.body.dispatchEvent(new FakeEvent('keydown', { altKey: true, shiftKey: true, code: 'KeyL' }))
  end(h)
  expect(settle(h)).toBe(0)
  expectColumn(h, 'b')
  expect(h.log.focusChanged).toEqual(['b'])
})

test.each(['launcher', 'Escape', 'blur'])('a native pan yields to %s before scrollend', (stop) => {
  const h = open()
  Object.assign(layer(h), { onscrollend: null })
  scroll(h, 900)
  expect(settle(h)).toBe(0)
  expect(layer(h).scrollLeft).toBe(900)
  if (stop === 'launcher') run(h, launcher)
  if (stop === 'blur') h.doc.defaultView.dispatchEvent(new FakeEvent('blur'))
  if (stop === 'Escape') {
    const event = new FakeEvent('keydown', { key: 'Escape', code: 'Escape' })
    h.doc.body.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
  }
  end(h)
  if (stop === 'launcher') run(h, { kind: Cmd.LayerEscape })
  expectColumn(h, 'a')
  expect(settle(h)).toBe(0)
})

test('a pending pan cannot steal focus under a layer or revive a removed window', () => {
  const h = open()
  wheel(client(h), { deltaX: 900 })
  run(h, launcher)
  expect(h.engine.focusedId).toBeNull()
  expect(settle(h)).toBe(0)
  expect(layer(h).scrollLeft).toBe(0)
  run(h, { kind: Cmd.LayerEscape })
  expectColumn(h, 'a')
  wheel(client(h), { deltaX: 900 })
  h.engine.run([{ kind: Cmd.RemoveWindow, id: 'c' }])
  settle(h)
  h.engine.frame.flush()
  expectColumn(h, 'a')
})

test('a window that withdrew its mount during a pan cannot take keyboard focus', () => {
  const h = open()
  wheel(client(h), { deltaX: 900 })
  const mount = h.views.mountOf('c')!
  expect(h.views.unregisterMount('c', mount)).toBe(true)
  settle(h)
  expectColumn(h, 'a')
  expect(h.log.focusChanged).toEqual([])
})

test('a window drag takes over a wheel gesture without a snap under the pointer', () => {
  const h = open()
  wheel(client(h), { deltaX: 100 })
  const title = h.part('a', 'wos-win-bar')
  const press = { pointerType: 'mouse', clientY: 28, buttons: 1 }
  title.dispatchEvent(new FakeEvent('pointerdown', { ...press, clientX: 180 }))
  h.doc.body.dispatchEvent(new FakeEvent('pointermove', { ...press, clientX: 220 }))
  expect(h.held).toBe('a')
  end(h)
  expect(settle(h)).toBe(0)
  expect(layer(h).scrollLeft).toBe(100)
  h.doc.body.dispatchEvent(new FakeEvent('keydown', { key: 'Escape', code: 'Escape' }))
  expectColumn(h, 'a')
  expect(h.log.reports).toEqual([])
})

test('maximizing, changing layout or changing workspace retires the wheel gesture', () => {
  const h = open()
  const maximize: WmCommand = { kind: Cmd.ToggleState, id: 'a', state: WindowStateKey.Maximized }
  const scrolling: WmCommand = {
    kind: Cmd.SetLayout,
    output: MAIN_OUTPUT,
    layout: LayoutMode.Scrolling,
  }
  wheel(client(h), { deltaX: 300 })
  run(h, maximize)
  expect(settle(h)).toBe(0)
  expectColumn(h, 'a')
  expect(wheel(client(h), { deltaX: 300 }).defaultPrevented).toBe(false)
  run(h, maximize)
  for (const layout of [LayoutMode.Tiling, LayoutMode.Floating]) {
    wheel(client(h), { deltaX: 300 })
    run(h, { ...scrolling, layout })
    expect(settle(h)).toBe(0)
    expect(wheel(client(h), { deltaX: 300 }).defaultPrevented).toBe(false)
    run(h, scrolling)
    expectColumn(h, 'a')
  }
  wheel(client(h), { deltaX: 300 })
  run(h, { kind: Cmd.CreateWorkspace, output: MAIN_OUTPUT, workspaceId: 'elsewhere' })
  expect(settle(h)).toBe(0)
  expect(h.engine.focusedId).toBeNull()
  expect(layer(h).scrollLeft).toBe(0)
})

test('phone, locked pointer and one-window outputs keep their own input', () => {
  const phone = open(MOBILE_VIEWPORT)
  expect(wheel(client(phone), { deltaX: 100 }).defaultPrevented).toBe(false)
  expect(phone.root.listenerCount('wheel')).toBe(0)
  const h = createViews({ layout: LayoutMode.Scrolling })
  h.mount(addTerminal('a'))
  expect(wheel(client(h), { deltaX: 100 }).defaultPrevented).toBe(false)
  h.mount(addTerminal('b'))
  h.doc.pointerLockElement = client(h)
  expect(wheel(client(h), { deltaX: -100 }).defaultPrevented).toBe(false)
  expect(settle(h)).toBe(0)
})

test('native overflow follows the wheel listener through layers, fills and minimization', () => {
  const h = open()
  const check = (free: boolean) => {
    expect(layer(h).dataset.wmScroll).toBe(free ? 'free' : 'pinned')
    expect(h.root.listenerCount('wheel')).toBe(Number(free))
  }
  check(true)
  run(h, launcher)
  check(false)
  run(h, { kind: Cmd.LayerEscape })
  check(true)
  const maximize = { kind: Cmd.ToggleState, id: 'a', state: WindowStateKey.Maximized }
  run(h, maximize)
  check(false)
  run(h, maximize)
  check(true)
  for (const id of ['d', 'c', 'b'])
    run(h, { kind: Cmd.ToggleState, id, state: WindowStateKey.Minimized })
  check(false)
  expectColumn(h, 'a')
  run(h, focus('b'))
  check(true)
  for (const id of ['a', 'b']) run(h, { kind: Cmd.Size, id, axis: SplitAxis.Horizontal, delta: -1 })
  check(false)
})

test('each workspace keeps its last viewport while another strip scrolls', () => {
  const h = open()
  run(h, focus('d'))
  const left = layer(h).scrollLeft
  expect(left).toBeGreaterThan(0)
  const terminal = h.frameOf('a')
  const grid = [terminal.style.width, terminal.style.height]
  const last = rectOf(h, 'd')!
  const projected = { ...last, x: last.x - left }
  run(h, { kind: Cmd.CreateWorkspace, output: MAIN_OUTPUT, workspaceId: 'other' })
  h.mount(addTerminal('single'))
  expect(layer(h).dataset.wmScroll).toBe('pinned')
  expectColumn(h, 'single')
  expect(terminal.hidden).toBe(true)
  expect([terminal.style.width, terminal.style.height]).toEqual(grid)
  expect(rectOf(h, 'd')).toEqual(projected)
  h.mount(addTerminal('second'))
  expect(layer(h).dataset.wmScroll).toBe('free')
  expect(layer(h).scrollLeft).toBeGreaterThan(0)
  expect(rectOf(h, 'd')).toEqual(projected)
  // Switching workspaces should never animate from the other workspace's scroll position.
  manualSlides(h)
  run(h, { kind: Cmd.SelectWorkspace, output: MAIN_OUTPUT, workspaceId: DEFAULT_WORKSPACE })
  expectColumn(h, 'd')
  expect(layer(h).scrollLeft).toBe(left)
  expect(rectOf(h, 'd')).toEqual(last)
  expect(h.frameOf('a')).toBe(terminal)
  expect(terminal.hidden).toBe(false)
})

test('a hidden popup parent keeps its page position while another four-column strip pans', () => {
  const h = open()
  run(h, focus('d'))
  const left = layer(h).scrollLeft
  const place = h.views.placeOf('d')!
  expect(place.atRest.x).toBe(DEFAULT_VIEWPORT.width / 2)
  run(h, { kind: Cmd.CreateWorkspace, output: MAIN_OUTPUT, workspaceId: 'other' })
  for (const id of ['e', 'f', 'g', 'h']) h.mount(addTerminal(id))
  expect(layer(h).scrollLeft).toBe(left)
  expect(h.views.placeOf('d')).toEqual({ ...place, hidden: true })

  manualSlides(h)
  run(h, focus('e'))
  scroll(h, left / 2)
  const moving = h.views.placeOf('h')!
  expect(moving.now.x).not.toBe(moving.atRest.x)
  expect(h.views.placeOf('d')).toEqual({ ...place, hidden: true })
  run(h, { kind: Cmd.SelectWorkspace, output: MAIN_OUTPUT, workspaceId: DEFAULT_WORKSPACE })
  expect(h.views.placeOf('d')).toEqual(place)
})

test('a minimized column stops sliding and keeps its own popup anchor', () => {
  const h = open()
  h.doc.defaultView.prefersReducedMotion = false
  const zoom = { kind: Cmd.ToggleState, id: 'd', state: WindowStateKey.Maximized }
  run(h, zoom)
  run(h, zoom, focus('a'))
  const parent = h.frameOf('d')
  const slide = parent.animations.at(-1)!
  expect(slide.playState).toBe('running')
  const place = h.views.placeOf('d')!
  run(h, { kind: Cmd.ToggleState, id: 'd', state: WindowStateKey.Minimized })
  expect(parent.hidden).toBe(true)
  expect(slide.playState).toBe('idle')
  run(h, focus('c'))
  expect(layer(h).scrollLeft).toBeGreaterThan(0)
  expect(h.views.placeOf('d')).toEqual({ ...place, hidden: true })
})

test('exclusive input and presentation replacement stop a pending gesture and remove listeners', () => {
  const h = open()
  wheel(client(h), { deltaX: 400 })
  h.views.setExclusiveInput(h.doc.createElement('div') as unknown as HTMLElement)
  expect(settle(h)).toBe(0)
  expectColumn(h, 'a')
  h.views.setExclusiveInput(null)
  wheel(client(h), { deltaX: 400 })
  h.presentation.abort()
  expect(h.root.listenerCount('wheel')).toBe(0)
  expect(layer(h).dataset.wmScroll).toBe('pinned')
  expect(settle(h)).toBe(0)
  h.output.present({ ...defaultWindowParts, footer: fakeFooter(h) }, h.abort.signal)
  expectColumn(h, 'a')
  expect(h.root.listenerCount('wheel')).toBe(1)
  expect(layer(h).dataset.wmScroll).toBe('free')
  wheel(client(h), { deltaX: 400 })
  h.abort.abort()
  expect(settle(h)).toBe(0)
  expect(h.root.listenerCount('wheel')).toBe(0)
})
