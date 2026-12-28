import { expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  LayoutMode,
  MAIN_OUTPUT,
  WindowKind,
  WmCommandKind as Cmd,
} from '../../../src/wm'
import { FakeEvent } from './fake-dom'
import { addTerminal, clearLog, createViews, placeAt, rectOf } from './harness'

const APP = 'app'
const viewport = { ...DEFAULT_VIEWPORT, width: 1440, height: 836 }
const origin = { left: 20, top: 28 }
const pastRight = { left: 1500, top: 510, width: 120, height: 28 }
const pastBottom = { left: 1150, top: 920, width: 200, height: 46 }

/** Deliver geometry separately from focus, as the browser does after scrolling inner panels. */
function floating() {
  const h = createViews({ viewport })
  const pending: (() => void)[] = []
  let box: typeof pastRight & { right: number; bottom: number }
  class Observer {
    constructor(readonly report: (entries: unknown[]) => void) {}
    observe(target: Element) {
      // Even a disconnected observer can already have a queued notification.
      pending.push(() =>
        this.report([{ target, rootBounds: { ...origin, ...viewport }, boundingClientRect: box }]),
      )
    }
    disconnect() {}
  }
  Object.assign(h.doc.defaultView, { IntersectionObserver: Observer })
  h.mount(addTerminal('terminal'))
  const { mount } = h.mount({
    kind: Cmd.AddWindow,
    id: APP,
    windowKind: WindowKind.App,
    committed: { width: 850, height: 560 },
  })
  const control = h.doc.createElement('button')
  Object.assign(control, { matches: (selector: string) => selector === ':focus-visible' })
  mount.tabIndex = -1
  mount.append(control)
  h.engine.run([placeAt(APP, 770, 413)])
  h.engine.frame.flush()
  clearLog(h.log)
  const focus = () => {
    control.focus()
    control.dispatchEvent(new FakeEvent('focusin'))
  }
  const report = (bounds = pastRight) => {
    box = { ...bounds, right: bounds.left + bounds.width, bottom: bounds.top + bounds.height }
    for (const deliver of pending.splice(0)) deliver()
  }
  return { h, mount, control, focus, report, pending, position: () => rectOf(h, APP)! }
}

test('a clipped keyboard control brings just its own floating frame back on the clipped axis', () => {
  const { h, control, focus, report, position } = floating()
  const terminal = rectOf(h, 'terminal')
  const dropped = position()
  focus()
  expect(position()).toBe(dropped)
  report({ ...pastRight, left: 1000 })
  expect(h.log.reports).toEqual([])
  focus()
  report()
  expect(position()).toEqual({ ...dropped, x: viewport.width - dropped.width })
  const horizontal = position()
  focus()
  report(pastBottom)
  expect(position()).toEqual({ ...horizontal, y: viewport.height - dropped.height })
  expect(h.doc.activeElement).toBe(control)
  expect(rectOf(h, 'terminal')).toEqual(terminal)
  expect(h.log.reports).toHaveLength(2)
  expect(h.log.configures).toEqual([])
})

test('a Tab to a visible control in an in-bounds app needs no measurement', () => {
  const { h, focus, pending } = floating()
  h.engine.run([placeAt(APP, 120, 80)])
  h.engine.frame.flush()
  focus()
  expect(pending).toHaveLength(0)
})

test('an offscreen control on the left reveals the window without changing its height or y', () => {
  const { h, focus, report, position } = floating()
  h.engine.run([placeAt(APP, -200, 400)])
  h.engine.frame.flush()
  const dropped = position()
  focus()
  report({ ...pastRight, left: -30 })
  expect(position()).toEqual({ ...dropped, x: 0 })
})

test('restoring the client and pressing a control leave a deliberate overhang alone', () => {
  const { h, mount, control, focus, report, position } = floating()
  const dropped = position()
  mount.focus()
  mount.dispatchEvent(new FakeEvent('focusin'))
  control.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'mouse', buttons: 1 }))
  focus()
  control.dispatchEvent(new FakeEvent('pointerup', { pointerType: 'mouse' }))
  report()
  expect(position()).toEqual(dropped)
  expect(h.log.reports).toEqual([])
})

test.each(['blur', 'refocus', 'move', 'detach', 'layout', 'pause', 'press', 'unregister'])(
  'a deferred reveal is discarded after %s',
  (change) => {
    const { h, control, focus, report, pending } = floating()
    focus()
    expect(pending).toHaveLength(1)
    if (change === 'blur') h.doc.focused = false
    if (change === 'refocus') {
      control.dispatchEvent(new FakeEvent('blur', { bubbles: false }))
      control.focus()
    }
    if (change === 'move') h.engine.run([placeAt(APP, 780, 413)])
    if (change === 'detach') control.remove()
    if (change === 'unregister') h.views.unregisterMount(APP, h.views.mountOf(APP)!)
    if (change === 'press') {
      control.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'mouse', buttons: 1 }))
      control.dispatchEvent(new FakeEvent('pointerup', { pointerType: 'mouse' }))
    }
    if (change === 'layout')
      h.engine.run([{ kind: Cmd.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Tiling }])
    if (change === 'pause') h.presentation.abort()
    const before = h.engine.frame.get()
    report()
    expect(h.engine.frame.get()).toBe(before)
  },
)
