import { expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  DestinationKind,
  LayoutMode,
  MAIN_OUTPUT,
  WindowStateKey,
  WmCommandKind,
} from '../../../src/wm'
import { isBoxCovered } from '../../../src/wm/view/coverage'
import { FakeEvent } from './fake-dom'
import {
  addTerminal,
  addWayland,
  createViews,
  MOBILE_VIEWPORT,
  rectOf,
  type ViewHarness,
} from './harness'

const COVERED = 'data-wm-covered'
const BACK = 'back'
const FRONT = 'front'

function covered(h: ViewHarness, id: string): boolean {
  return h.frameOf(id).hasAttribute(COVERED)
}

test('63 floating terminals paint the top canvas at each repeated position', () => {
  const viewport = { ...DEFAULT_VIEWPORT, width: 1408, height: 773 }
  const h = createViews({ viewport })
  const ids = Array.from({ length: 63 }, (_, i) => String(i + 1))
  for (const id of ids) h.mount(addTerminal(id))

  const visible = ids.filter((id) => !covered(h, id))
  const positions = new Set(ids.map((id) => h.frameOf(id).style.translate))
  expect(positions.size).toBeLessThan(ids.length)
  expect(visible).toHaveLength(positions.size)
  expect(new Set(visible.map((id) => h.frameOf(id).style.translate))).toEqual(positions)

  const behind = ids.find((id) => covered(h, id))!
  h.engine.run([{ kind: WmCommandKind.Focus, id: behind }])
  expect(covered(h, behind)).toBe(false)
  expect(ids.filter((id) => !covered(h, id))).toHaveLength(positions.size)
})

test('a fading or sliding window cannot mask a live terminal until it lands', () => {
  const h = createViews()
  h.mount(addTerminal(BACK))
  h.doc.defaultView.prefersReducedMotion = false
  h.mount(addTerminal(FRONT, { requested: { maximized: true } }))
  const front = h.frameOf(FRONT)
  expect(covered(h, BACK)).toBe(false)
  front.animations.at(-1)!.finish()
  expect(covered(h, BACK)).toBe(true)

  const toggle = { kind: WmCommandKind.ToggleState, id: FRONT, state: WindowStateKey.Maximized }
  h.engine.run([toggle])
  h.clock.tick()
  expect(covered(h, BACK)).toBe(false)
  front.animations.at(-1)!.finish()
  h.engine.run([toggle])
  h.clock.tick()
  expect(covered(h, BACK)).toBe(false)
  front.animations.at(-1)!.finish()
  expect(covered(h, BACK)).toBe(true)

  h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: FRONT }])
  h.clock.tick()
  expect(covered(h, BACK)).toBe(false)
})

test('an app under a maximized terminal is not shown, and is again when an edge shows', () => {
  const h = createViews()
  h.mount(addWayland(BACK, { width: 300, height: 200 }))
  h.mount(addTerminal(FRONT, { requested: { maximized: true } }))
  h.clock.tick()
  expect([h.views.isShown(BACK), h.views.isShown(FRONT)]).toEqual([false, true])
  h.engine.run([{ kind: WmCommandKind.ToggleState, id: FRONT, state: WindowStateKey.Maximized }])
  h.clock.tick()
  const { x, y, width } = rectOf(h, BACK)!
  const to = { kind: DestinationKind.Position, x: x + width - 1, y }
  h.engine.run([{ kind: WmCommandKind.Place, id: FRONT, to }])
  h.clock.tick()
  expect(h.views.isShown(BACK)).toBe(true)
})

/** Closes `back` under a maximized terminal, with motion on. */
function closeCovered(back: ReturnType<typeof addTerminal>) {
  const h = createViews()
  h.mount(back)
  h.mount(addTerminal(FRONT, { requested: { maximized: true } }))
  h.clock.tick()
  expect(covered(h, BACK)).toBe(true)
  h.doc.defaultView.prefersReducedMotion = false
  const frame = h.frameOf(BACK)
  h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: BACK }])
  h.clock.tick()
  return frame
}

test('a covered terminal that closes leaves at once, and an app still fades', () => {
  const terminal = closeCovered(addTerminal(BACK))
  expect(terminal.isConnected).toBe(false)
  const app = closeCovered(addWayland(BACK, { width: 300, height: 200 }))
  expect(app.isConnected).toBe(true)
  app.animations.at(-1)!.finish()
  expect(app.isConnected).toBe(false)
})

test('uncovering one edge restores the canvas in the move frame', () => {
  const h = createViews({ viewport: { ...DEFAULT_VIEWPORT, width: 700, height: 498 } })
  h.mount(addTerminal('first'))
  h.mount(addTerminal(BACK))
  h.mount(addTerminal(FRONT))
  expect(covered(h, BACK)).toBe(true)
  const { x, y } = rectOf(h, FRONT)!
  const to = { kind: DestinationKind.Position, x: x + 1, y }
  h.engine.run([{ kind: WmCommandKind.Place, id: FRONT, to }])
  h.clock.tick()
  expect(covered(h, BACK)).toBe(false)
})

/** A terminal right over another one, and what a mouse does that took it by its title. */
function dragFront() {
  const h = createViews({ viewport: { ...DEFAULT_VIEWPORT, width: 700, height: 498 } })
  for (const id of ['first', BACK, FRONT]) h.mount(addTerminal(id))
  const { x, y } = rectOf(h, FRONT)!
  const send = (type: string, dx: number) => {
    const at = { clientX: x + 40 + dx, clientY: y + 12 }
    const buttons = type === 'pointerup' ? 0 : 1
    const target = type === 'pointerdown' ? h.part(FRONT, 'wos-win-bar') : h.doc.body
    target.dispatchEvent(new FakeEvent(type, { pointerType: 'mouse', buttons, ...at }))
  }
  send('pointerdown', 0)
  h.clock.tick()
  return { h, send }
}

test('a terminal under a dragged window is drawn from the pick-up on', () => {
  const { h, send } = dragFront()
  expect(covered(h, BACK)).toBe(true)
  send('pointermove', 60)
  expect(h.held).toBe(FRONT)
  expect(covered(h, BACK)).toBe(false)
  h.clock.tick()
  // The engine still has the window in its old place, whatever else is drawn meanwhile.
  h.engine.run([{ kind: WmCommandKind.UpdateWindow, id: BACK, title: 'renamed' }])
  h.clock.tick()
  expect(covered(h, BACK)).toBe(false)
  send('pointerup', 60)
  expect(h.held).toBeNull()
  expect(covered(h, BACK)).toBe(false)
})

test('a window that is put back covers the terminal under it once it has landed', () => {
  const { h, send } = dragFront()
  h.doc.defaultView.prefersReducedMotion = false
  send('pointermove', 60)
  h.clock.tick()
  h.doc.body.dispatchEvent(new FakeEvent('keydown', { key: 'Escape', code: 'Escape' }))
  expect(h.held).toBeNull()
  expect(covered(h, BACK)).toBe(false)
  h.frameOf(FRONT).animations.at(-1)!.finish()
  expect(covered(h, BACK)).toBe(true)
})

test('switching to cards or columns drops floating coverage', () => {
  const h = createViews({ viewport: { ...DEFAULT_VIEWPORT, width: 700, height: 498 } })
  h.mount(addTerminal(BACK))
  h.mount(addTerminal(FRONT))
  expect(covered(h, BACK)).toBe(true)
  h.engine.run([
    { kind: WmCommandKind.SetViewport, output: MAIN_OUTPUT, viewport: MOBILE_VIEWPORT },
  ])
  h.clock.tick()
  expect(h.toggleOverview()).toBe(true)
  h.clock.tick()
  expect(covered(h, BACK)).toBe(false)
  expect(covered(h, FRONT)).toBe(false)
  h.engine.run([
    { kind: WmCommandKind.SetViewport, output: MAIN_OUTPUT, viewport: DEFAULT_VIEWPORT },
    { kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Scrolling },
  ])
  h.clock.tick()
  expect(covered(h, BACK)).toBe(false)
  expect(covered(h, FRONT)).toBe(false)
})

test('windows cover a box together only when they leave no part of it exposed', () => {
  const box = { left: 10, top: 10, right: 30, bottom: 30 }
  const left = { left: 0, top: 0, right: 20, bottom: 40 }
  const above = { left: 20, top: 0, right: 40, bottom: 20 }
  const below = { left: 15, top: 20, right: 40, bottom: 40 }
  expect(isBoxCovered(box, [left, above, below])).toBe(true)
  expect(isBoxCovered(box, [below, above, left])).toBe(true)
  expect(isBoxCovered(box, [left, above])).toBe(false)
  expect(isBoxCovered(box, [left, above, { ...below, top: 21 }])).toBe(false)
  expect(isBoxCovered(box, [])).toBe(false)
})
