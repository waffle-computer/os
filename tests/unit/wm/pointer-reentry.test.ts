import { expect, test } from 'bun:test'
import { LayoutMode, ResizeEdge, WmCommandKind } from '../../../src/wm'
import { FakeEvent } from './fake-dom'
import {
  addTerminal,
  addWayland,
  clearLog,
  createViews,
  expectDeferredScroll,
  type ViewHarness,
} from './harness'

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
  expectDeferredScroll(h, layer, mouse('pointerup', 800))
  h.abort.abort()
})

test.each(['tap', 'hold', 'mouse press'])(
  'a title %s cannot retire the resize started by its focus callback',
  (kind) => {
    const h = createViews({ layout: LayoutMode.Floating })
    h.mount(addTerminal(ID))
    h.mount(addWayland(OTHER, { width: 400, height: 300 }))
    h.engine.run([{ kind: WmCommandKind.Focus, id: OTHER }])
    h.engine.frame.flush()
    const title = h.part(ID, 'wos-win-bar')
    const edge = h.part(OTHER, 'wos-resize-se')
    let replaced = false
    h.engine.frame.subscribe(() => {
      if (replaced || h.engine.focusedId !== ID) return
      replaced = true
      edge.dispatchEvent(mouse('pointerdown', 500))
    }, h.abort.signal)
    if (kind === 'mouse press') title.dispatchEvent(mouse('pointerdown', 420))
    else {
      title.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'touch' }))
      if (kind === 'hold') h.doc.defaultView.runTimers()
      expect(h.held).toBe(kind === 'hold' ? ID : null)
      title.dispatchEvent(new FakeEvent('pointerup', { pointerType: 'touch' }))
    }
    expect(replaced).toBe(true)
    expect(edge.pointerCaptures).toEqual([1])
    expect(h.engine.interacting).toBe(true)
    clearLog(h.log)
    edge.dispatchEvent(mouse('pointerup', 535))
    expect(h.engine.interacting).toBe(false)
    expect(edge.pointerCaptures).toEqual([])
    expect(h.log.configures).toMatchObject([{ id: OTHER, width: 435, height: 300 }])
    h.abort.abort()
  },
)

test.each([LayoutMode.Scrolling, LayoutMode.Floating])(
  'a client cannot claim a queued resize during focus in %s',
  (layout) => {
    const h = createViews({ layout })
    h.mount(addWayland(ID, { width: 400, height: 300 }))
    if (layout === LayoutMode.Floating) {
      const edge = h.part(ID, 'wos-resize-se')
      edge.dispatchEvent(mouse('pointerdown', 500))
      edge.dispatchEvent(mouse('pointerup', 535))
      expect(h.log.configures.at(-1)).toMatchObject({ id: ID, width: 435 })
    }
    h.mount(addTerminal(OTHER))
    h.engine.run([{ kind: WmCommandKind.Focus, id: OTHER }])
    h.engine.frame.flush()
    const accepted: boolean[] = []
    h.engine.frame.subscribe(() => {
      if (accepted.length || h.engine.focusedId !== ID) return
      accepted.push(h.views.adopt(ID, ResizeEdge.Right))
      clearLog(h.log)
    }, h.abort.signal)
    const canvas = h.frameOf(ID).querySelector('canvas')!
    canvas.dispatchEvent(mouse('pointerdown', 500))
    expect(accepted).toEqual([false])
    expect(h.log.configures).toEqual([])
    expect(h.engine.interacting).toBe(false)
    canvas.dispatchEvent(mouse('pointerup', 535))
    expect(h.engine.interacting).toBe(false)
    if (layout === LayoutMode.Floating) {
      h.engine.run([{ kind: WmCommandKind.Focus, id: OTHER }])
      expect(h.log.configures.find((c) => c.id === ID)?.width).toBe(435)
    }
    h.abort.abort()
  },
)
