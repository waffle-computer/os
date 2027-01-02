import { expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  LayoutMode,
  MAIN_OUTPUT,
  WindowKind,
  WindowStateKey,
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
  const focus = (target = control) => {
    target.focus()
    target.dispatchEvent(new FakeEvent('focusin'))
  }
  const report = (bounds = pastRight) => {
    box = { ...bounds, right: bounds.left + bounds.width, bottom: bounds.top + bounds.height }
    for (const deliver of pending.splice(0)) deliver()
  }
  return { h, mount, control, focus, report, pending, position: () => rectOf(h, APP)! }
}

function restoring() {
  const fixture = floating()
  const { h } = fixture
  const zoom = { kind: Cmd.ToggleState, id: APP, state: WindowStateKey.Maximized }
  h.engine.run([placeAt(APP, 100, viewport.height)])
  h.engine.frame.flush()
  h.doc.defaultView.prefersReducedMotion = false
  h.engine.run([zoom])
  h.engine.frame.flush()
  h.frameOf(APP).animations.at(-1)!.finish()
  h.engine.run([zoom])
  h.engine.frame.flush()
  const slide = h.frameOf(APP).animations.at(-1)!
  expect(slide.playState).toBe('running')
  return { fixture, slide }
}

test('Tab during restore measures the focused control after its slide finishes', () => {
  const { fixture, slide } = restoring()
  const { h, focus, report, pending, position } = fixture
  const restored = position()
  expect(restored.y + h.engine.frame.get().windows.get(APP)!.titleBarHeightPx).toBe(viewport.height)
  focus()
  expect(pending).toHaveLength(0)
  slide.finish()
  report({ ...pastBottom, left: 150 })
  expect(position()).toEqual({ ...restored, y: viewport.height - restored.height })
})

test.each(['press', 'blur', 'move', 'detach'])(
  'a %s during restore cancels the reveal',
  (change) => {
    const { fixture, slide } = restoring()
    const { h, control, focus, pending } = fixture
    focus()
    if (change === 'blur') control.dispatchEvent(new FakeEvent('blur', { bubbles: false }))
    if (change === 'press') {
      control.dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'mouse', buttons: 1 }))
      control.dispatchEvent(new FakeEvent('pointerup', { pointerType: 'mouse' }))
    }
    if (change === 'move') {
      h.engine.run([placeAt(APP, 150, 500)])
      h.engine.frame.flush()
      expect(slide.playState).toBe('idle')
    }
    if (change === 'detach') control.remove()
    slide.finish()
    expect(pending).toHaveLength(0)
    expect(control.listenerCount('blur')).toBe(0)
  },
)

test('an unrelated title update cannot cancel a pending keyboard reveal', () => {
  const { h, focus, report, position } = floating()
  const dropped = position()
  focus()
  h.engine.run([{ kind: Cmd.UpdateWindow, id: 'terminal', title: 'New prompt' }])
  h.engine.frame.flush()
  report()
  expect(position()).toEqual({ ...dropped, x: viewport.width - dropped.width })
})

test('rapid Tab after a horizontal reveal can expose the next control vertically', () => {
  const { h, focus, control, mount, report, position } = floating()
  h.doc.defaultView.prefersReducedMotion = false
  const next = h.doc.createElement('input')
  Object.assign(next, { matches: () => true })
  mount.append(next)
  const dropped = position()
  focus()
  report()
  expect(position()).toEqual({ ...dropped, x: viewport.width - dropped.width })
  control.dispatchEvent(new FakeEvent('blur', { bubbles: false }))
  focus(next)
  report(pastBottom)
  expect(position()).toMatchObject({
    x: viewport.width - dropped.width,
    y: viewport.height - dropped.height,
  })
  expect(h.doc.activeElement).toBe(next)
})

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

test('Tab raises a covered app and keeps its title button focused when the client takes focus', () => {
  const { h, control, focus, pending } = floating()
  h.engine.run([placeAt(APP, 120, 80)])
  h.mount(addTerminal('cover', { requested: { maximized: true } }))
  expect(h.views.isShown(APP)).toBe(false)
  const flush = h.onEffect
  h.onEffect = (name) => {
    flush?.(name)
    if (name === 'focusChanged') control.focus()
  }
  const close = h.part(APP, 'wos-win-close')
  focus(close)
  expect(h.engine.focusedId).toBe(APP)
  expect(h.views.isShown(APP)).toBe(true)
  expect(h.doc.activeElement).toBe(close)
  expect(pending).toHaveLength(0)
})

test('Tab still reveals a clipped title button in the already focused app', () => {
  const { h, focus, report, position } = floating()
  const close = h.part(APP, 'wos-win-close')
  Object.assign(close, { matches: () => true })
  const dropped = position()
  focus(close)
  report()
  expect(position()).toEqual({ ...dropped, x: viewport.width - dropped.width })
  expect(h.doc.activeElement).toBe(close)
  expect(h.log.focusRefreshed).toEqual([])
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
