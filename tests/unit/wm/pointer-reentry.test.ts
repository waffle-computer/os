import { expect, test } from 'bun:test'
import { WmCommandKind } from '../../../src/wm'
import { FakeEvent } from './fake-dom'
import { addWayland, createViews, type ViewHarness } from './harness'

const ID = 'client'

function mouse(type: string, x: number) {
  return new FakeEvent(type, {
    pointerType: 'mouse',
    clientX: x,
    clientY: 400,
    button: 0,
    buttons: type === 'pointerup' ? 0 : 1,
  })
}

function lift(h: ViewHarness) {
  h.part(ID, 'wos-win-bar').dispatchEvent(mouse('pointerdown', 500))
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
  lift(h)
  let replaced = false
  h.engine.frame.subscribe(() => {
    if (replaced) return
    replaced = true
    h.doc.body.dispatchEvent(new FakeEvent('keydown', { key: 'Escape', code: 'Escape' }))
    lift(h)
  }, h.abort.signal)
  h.engine.run([{ kind: WmCommandKind.UpdateWindow, id: ID, title: 'Bash' }])
  h.doc.body.dispatchEvent(mouse('pointerup', 530))
  expect(replaced).toBe(true)
  expect(h.held).toBe(ID)
  h.doc.body.dispatchEvent(mouse('pointermove', 550))
  h.clock.tick()
  expect(h.frameOf(ID).style.transform).toBe('translate(50px, 0px) scale(1)')
  h.doc.body.dispatchEvent(mouse('pointerup', 550))
  expect(h.held).toBeNull()
  h.abort.abort()
})
