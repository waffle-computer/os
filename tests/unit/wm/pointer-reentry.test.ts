import { expect, test } from 'bun:test'
import { LayoutMode, MAIN_OUTPUT, WmCommandKind } from '../../../src/wm'
import { FakeEvent } from './fake-dom'
import { addWayland, createViews, type ViewHarness } from './harness'

const ID = 'client'
const OTHER = 'other'

function mouse(type: string, x: number) {
  return new FakeEvent(type, {
    pointerType: 'mouse',
    clientX: x,
    clientY: 400,
    button: 0,
    buttons: type === 'pointerup' ? 0 : 1,
  })
}

function lift(h: ViewHarness, id = ID) {
  h.part(id, 'wos-win-bar').dispatchEvent(mouse('pointerdown', 500))
  h.doc.body.dispatchEvent(mouse('pointermove', 520))
}

test.each(['pointerdown', 'pointerup'])('%s during pickup retires the original press', (type) => {
  const h = createViews({
    onWindowHeld(id) {
      if (id === ID) h.doc.body.dispatchEvent(mouse(type, 560))
    },
  })
  h.mount(addWayland(ID, { width: 400, height: 300 }))
  lift(h)
  expect(h.held).toBeNull()
  expect(h.frameOf(ID).pointerCaptures).toEqual([])
  h.abort.abort()
})

test('a drag started while publishing the release frame keeps its own capture', () => {
  const h = createViews()
  h.mount(addWayland(ID, { width: 400, height: 300 }))
  h.mount(addWayland(OTHER, { width: 400, height: 300 }))
  lift(h)
  let replaced = false
  h.engine.frame.subscribe(() => {
    if (replaced) return
    replaced = true
    h.doc.body.dispatchEvent(new FakeEvent('keydown', { key: 'Escape', code: 'Escape' }))
    lift(h, OTHER)
  }, h.abort.signal)
  h.engine.run([{ kind: WmCommandKind.UpdateWindow, id: ID, title: 'Bash' }])
  h.doc.body.dispatchEvent(mouse('pointerup', 530))
  expect(replaced).toBe(true)
  expect(h.held).toBe(OTHER)
  expect(h.frameOf(OTHER).pointerCaptures).toEqual([1])
  h.doc.body.dispatchEvent(mouse('pointermove', 550))
  h.clock.tick()
  expect(h.frameOf(OTHER).style.transform).toBe('translate(50px, 0px) scale(1)')
  h.doc.body.dispatchEvent(mouse('pointerup', 550))
  expect(h.frameOf(OTHER).pointerCaptures).toEqual([])
  expect(h.held).toBeNull()
  h.abort.abort()
})

test('putting back an interrupted pickup leaves the strip under the new press', () => {
  const h = createViews({
    layout: LayoutMode.Scrolling,
    onWindowHeld(id) {
      if (id === ID) h.part(OTHER, 'wos-win-bar').dispatchEvent(mouse('pointerdown', 800))
    },
  })
  for (const id of [ID, OTHER, 'third', 'fourth'])
    h.mount(addWayland(id, { width: 400, height: 300 }))
  h.engine.run([{ kind: WmCommandKind.Focus, id: ID }])
  h.engine.frame.flush()
  const layer = h.root.findFirst((el) => el.classList.contains('wos-wm'))!
  expect(layer.scrollLeft).toBe(0)
  lift(h)
  expect(h.engine.focusedId).toBe(OTHER)
  expect(h.held).toBeNull()
  const requested = h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.scrollLeft!
  expect(requested).toBeGreaterThan(0)
  expect(layer.scrollLeft).toBe(0)
  h.doc.body.dispatchEvent(mouse('pointerup', 800))
  expect(layer.scrollLeft).toBe(requested)
  h.abort.abort()
})
