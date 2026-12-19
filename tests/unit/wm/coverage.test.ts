import { expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  LayoutMode,
  MAIN_OUTPUT,
  WindowStateKey,
  WmCommandKind,
} from '../../../src/wm'
import { addTerminal, createViews, MOBILE_VIEWPORT, type ViewHarness } from './harness'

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

test('uncovering one edge restores the canvas in the move frame', () => {
  const h = createViews({ viewport: { ...DEFAULT_VIEWPORT, width: 700, height: 498 } })
  h.mount(addTerminal('first'))
  h.mount(addTerminal(BACK))
  h.mount(addTerminal(FRONT))
  expect(covered(h, BACK)).toBe(true)
  h.engine.run([
    { kind: WmCommandKind.BeginMove, id: FRONT },
    { kind: WmCommandKind.PointerDelta, dx: 1, dy: 0 },
  ])
  h.clock.tick()
  expect(covered(h, BACK)).toBe(false)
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
