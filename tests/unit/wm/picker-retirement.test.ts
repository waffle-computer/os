import { expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  MAIN_OUTPUT,
  WmCommandKind as Cmd,
  type PickerActions,
  type PickerParts,
  type ViewportMetrics,
} from '../../../src/wm'
import { defaultPicker, defaultWindowParts } from '../../../src/wm/defaults'
import { FakeEvent, type FakeElement } from './fake-dom'
import { addTerminal, fakeFooter, MOBILE_VIEWPORT, type ViewHarness } from './harness'
import {
  animatedOverview,
  card,
  closeWhenAsked,
  drag,
  expectApp,
  find,
  flick,
  focus,
  hold,
  lift,
  lifted,
  MID_X,
  overviewOpen,
  phone,
  pickUp,
  pointer,
  settle,
  step,
} from './phone-harness'

const LANDSCAPE = { ...MOBILE_VIEWPORT, width: 844, height: 390 }

const element = (node: FakeElement) => node as unknown as HTMLElement

function viewport(h: ViewHarness, viewport: ViewportMetrics) {
  h.engine.run([{ kind: Cmd.SetViewport, output: MAIN_OUTPUT, viewport }])
  h.engine.frame.flush()
}

test('rotating out of the picker finishes an accepted flick exactly once', () => {
  const h = animatedOverview('a', 'b')
  closeWhenAsked(h)
  flick(h, 'b')
  step(h)
  expect(card(h, 'b').inert).toBe(true)
  expect(h.log.closes).toEqual([])
  viewport(h, LANDSCAPE)
  settle(h)
  expect(h.log.closes).toEqual(['b'])
  expect(h.engine.windowIds).toEqual(['a'])
  expect(h.engine.focusedId).toBe('a')
  h.abort.abort()
})

test('rotation abandons an unreleased lift and never repeats a pending close', () => {
  const h = animatedOverview('a', 'b')
  flick(h, 'a')
  settle(h)
  expect(h.log.closes).toEqual(['a'])
  const to = { x: MID_X, y: 50 }
  hold(h, card(h, 'b'), { x: MID_X, y: 400 }, to)
  expect(lifted(h, 'b')).toBeLessThan(-300)
  viewport(h, LANDSCAPE)
  lift(h, to)
  settle(h)
  expect(h.log.closes).toEqual(['a'])
  expect(h.engine.windowIds).toEqual(['a', 'b'])
  h.abort.abort()
})

test('disposing the presentation drops its flying close', () => {
  const h = animatedOverview('a', 'b')
  flick(h, 'b')
  h.presentation.abort()
  settle(h)
  expect(h.log.closes).toEqual([])
  h.abort.abort()
})

test('a close cannot follow a reused window ID through rotation', () => {
  const h = animatedOverview('a', 'b')
  const original = h.views.mountOf('b')!
  flick(h, 'b')
  const flush = h.onEffect
  h.onEffect = (name) => {
    flush?.(name)
    if (name !== 'focusChanged') return
    h.onEffect = flush
    h.views.unregisterMount('b', original)
    h.engine.run([{ kind: Cmd.RemoveWindow, id: 'b' }])
    h.mount(addTerminal('b', { title: 'Replacement' }))
  }
  viewport(h, LANDSCAPE)
  settle(h)
  expect(h.views.mountOf('b')).not.toBe(original)
  expect(h.engine.frame.get().windows.get('b')?.label).toBe('Replacement')
  expect(h.log.closes).toEqual([])
  h.abort.abort()
})

/** Replace a client under the same ID, normally in one delivered frame. */
function replacingCard(moveToEnd = false) {
  const h = phone('front')
  const id = 'shared'
  const { mount } = h.mount(addTerminal(id, { title: 'Original' }))
  if (moveToEnd) h.mount(addTerminal('last'))
  focus(h, 'front')
  h.presentation.abort()
  const signals = new Map<HTMLButtonElement, AbortSignal>()
  const disposed: HTMLButtonElement[] = []
  const picker: PickerParts = {
    ...defaultPicker,
    card(slots) {
      signals.set(slots.button, slots.signal)
      const view = defaultPicker.card(slots)
      return { update: view.update, dispose: () => disposed.push(slots.button) }
    },
  }
  h.output.present({ ...defaultWindowParts, picker, footer: fakeFooter(h) }, h.abort.signal)
  h.doc.defaultView.prefersReducedMotion = false
  h.views.toggleOverview()
  const old = card(h, id)
  old.focus()
  old.dispatchEvent(new FakeEvent('focusin'))
  settle(h)
  const signalOf = (node: FakeElement) => signals.get(node as unknown as HTMLButtonElement)!
  const oldSignal = signalOf(old)

  function replace(flushRemoval = false) {
    const delivered: boolean[] = []
    h.engine.frame.subscribe((frame) => delivered.push(frame.windows.has(id)), h.abort.signal)
    h.engine.run([{ kind: Cmd.RemoveWindow, id }])
    if (flushRemoval) h.engine.frame.flush()
    h.views.unregisterMount(id, element(mount))
    const next = h.mount(addTerminal(id, { title: 'Successor', focus: false }))
    expect(delivered).toEqual(flushRemoval ? [false, true] : [true])
    expect(h.frameOf(id).contains(next.mount)).toBe(true)
    expect(overviewOpen(h)).toBe(true)
  }

  function checkSuccessor() {
    const fresh = card(h, id)
    expect(oldSignal.aborted).toBe(true)
    expect(disposed.filter((node) => node === element(old))).toHaveLength(1)
    expect(old.isConnected).toBe(false)
    expect(fresh).not.toBe(old)
    expect(signalOf(fresh)).not.toBe(oldSignal)
    expect(signalOf(fresh).aborted).toBe(false)
    expect(fresh.inert).toBe(false)
    expect(fresh.attributes.get('aria-label')).toBe('Successor')
    expect(old.attributes.get('aria-label')).toBe('Original')
    old.click()
    settle(h)
    expect(overviewOpen(h)).toBe(true)
    fresh.focus()
    fresh.dispatchEvent(new FakeEvent('focusin'))
    settle(h)
    expect(h.frameOf(id).hidden).toBe(false)
    expect(h.part(id, 'wos-card-under').children).toHaveLength(1)
    const at = { x: MID_X, y: 400 }
    fresh.dispatchEvent(pointer('pointerdown', at, 0))
    lift(h, at)
    fresh.dispatchEvent(new FakeEvent('click', { detail: 1 }))
    settle(h)
    expectApp(h, id)
    expect(h.log.closes).toEqual([])
    h.abort.abort()
    expect(disposed.filter((node) => node === element(old))).toHaveLength(1)
    expect(disposed.filter((node) => node === element(fresh))).toHaveLength(1)
  }
  return { h, id, replace, checkSuccessor }
}

test.each([false, true])(
  'a flying close cannot close a new mount with the same ID, reordered = %p',
  (reordered) => {
    const { h, id, replace, checkSuccessor } = replacingCard(reordered)
    flick(h, id)
    expect(card(h, id).inert).toBe(true)
    expect(h.log.closes).toEqual([])
    replace()
    settle(h)
    expect(h.log.closes).toEqual([])
    checkSuccessor()
  },
)

test.each([false, true])(
  'a moving lift stops at replacement, removal delivered first = %p',
  (flushRemoval) => {
    const { h, id, replace, checkSuccessor } = replacingCard()
    card(h, id).dispatchEvent(pointer('pointerdown', { x: MID_X, y: 500 }, 0))
    drag(h, { x: MID_X, y: 400 })
    expect(lifted(h, id)).toBeLessThan(0)
    replace(flushRemoval)
    const end = { x: MID_X, y: 40 }
    drag(h, end, 900)
    const inherited = lifted(h, id)
    lift(h, end)
    const inert = card(h, id).inert
    settle(h)
    expect(h.log.closes).toEqual([])
    expect(inherited).toBeCloseTo(0)
    expect(inert).toBe(false)
    checkSuccessor()
  },
)

test('a trailing pointer click cannot select the successor of the pressed card', () => {
  const { h, id, replace, checkSuccessor } = replacingCard()
  const at = { x: MID_X, y: 400 }
  card(h, id).dispatchEvent(pointer('pointerdown', at, 0))
  replace()
  lift(h, at)
  card(h, id).dispatchEvent(new FakeEvent('click', { detail: 1 }))
  settle(h)
  expect(overviewOpen(h)).toBe(true)
  checkSuccessor()
})

test('a pending selection cannot focus a new mount with the same ID', () => {
  const { h, id, replace, checkSuccessor } = replacingCard()
  card(h, id).click()
  step(h)
  replace()
  settle(h)
  expect(overviewOpen(h)).toBe(true)
  expect(h.engine.focusedId).toBeNull()
  checkSuccessor()
})

test('a held card cannot reorder a new mount with the same ID', () => {
  const { h, id, replace, checkSuccessor } = replacingCard()
  const to = { x: MID_X - 135, y: 400 }
  pickUp(h, id)
  settle(h)
  drag(h, to)
  settle(h)
  replace()
  lift(h, to)
  settle(h)
  expect(h.engine.windowIds).toEqual(['front', id])
  checkSuccessor()
})

test('the retiring card releases its signal, button and content exactly once', () => {
  const { replace, checkSuccessor } = replacingCard()
  replace()
  checkSuccessor()
})

test('card abort, disposal and footer release cannot use the retiring chooser', () => {
  const h = phone('one')
  h.presentation.abort()
  let saved: PickerActions | undefined
  const attempts: string[] = []
  let leaving = false
  function launch(from: string) {
    if (!leaving) return
    attempts.push(from)
    saved!.newTerminal()
  }
  const picker: PickerParts = {
    action: {
      ...defaultPicker.action,
      activate(actions) {
        saved = actions
      },
    },
    card({ signal }) {
      signal.addEventListener('abort', () => launch('abort'), { once: true })
      return { update() {}, dispose: () => launch('dispose') }
    },
  }
  const footer = {
    ...fakeFooter(h),
    cover(covered: boolean) {
      if (!covered) launch('footer')
    },
  }
  h.output.present({ ...defaultWindowParts, picker, footer }, h.abort.signal)
  h.views.toggleOverview()
  find(h, 'wos-card-new').click()
  saved!.newTerminal()
  expect(h.newTerminals).toBe(1)
  h.views.toggleOverview()
  leaving = true
  viewport(h, DEFAULT_VIEWPORT)
  expect(attempts.toSorted()).toEqual(['abort', 'dispose', 'footer'])
  expect(h.newTerminals).toBe(1)
  h.abort.abort()
})

test('a chooser returning from a layout flip cannot dismiss the new picker', () => {
  const h = phone('one')
  h.presentation.abort()
  let calls = 0
  const action = {
    ...defaultPicker.action,
    activate() {
      if (++calls !== 1) return
      viewport(h, DEFAULT_VIEWPORT)
      viewport(h, MOBILE_VIEWPORT)
      h.views.toggleOverview()
      expect(overviewOpen(h)).toBe(true)
    },
  }
  h.output.present(
    { ...defaultWindowParts, picker: { ...defaultPicker, action }, footer: fakeFooter(h) },
    h.abort.signal,
  )
  h.views.toggleOverview()
  const old = find(h, 'wos-card-new')
  old.click()
  expect(overviewOpen(h)).toBe(true)
  expect(find(h, 'wos-card-new')).not.toBe(old)
  find(h, 'wos-card-new').click()
  expect(calls).toBe(2)
  expectApp(h, 'one')
  h.abort.abort()
})
