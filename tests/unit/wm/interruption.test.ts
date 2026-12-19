import { defaultWindowParts } from '../../../src/wm/defaults'
import { expect, test } from 'bun:test'
import { LayoutMode, MAIN_OUTPUT, WmCommandKind as Cmd } from '../../../src/wm'
import { FakeEvent, type FakeElement } from './fake-dom'
import { addTerminal, createViews, fakeFooter, MOBILE_VIEWPORT, type ViewHarness } from './harness'
import { expectApp, phone, settle } from './phone-harness'

const element = (node: FakeElement) => node as unknown as HTMLElement

function takeTitle(h: ViewHarness) {
  h.part('two', 'wos-win-bar').dispatchEvent(new FakeEvent('pointerdown', { pointerType: 'mouse' }))
  h.doc.body.dispatchEvent(new FakeEvent('pointermove', { buttons: 1, clientX: 80 }))
  expect(h.held).toBe('two')
}

test.each(['layout', 'drop', 'escape'])('replace the output inside drag release on %s', (end) => {
  const next = new AbortController()
  const h = createViews({
    onWindowHeld(id) {
      if (id !== null || h.abort.signal.aborted) return
      h.abort.abort()
      // The disappearing layer reports once so any live popup can hide.
      expect(h.layoutApplied).toBe(1)
      h.layoutApplied = 0
      const output = h.views.attachOutput(MAIN_OUTPUT, element(h.root), next.signal)
      output.present({ ...defaultWindowParts, pageKeys: true, footer: fakeFooter(h) }, next.signal)
    },
  })
  const one = h.mount(addTerminal('one'))
  const two = h.mount(addTerminal('two'))
  const before = h.engine.frame.get()
  const old = h.frameOf('two')
  takeTitle(h)
  h.layoutApplied = 0
  if (end === 'layout') {
    h.engine.run([{ kind: Cmd.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Tiling }])
    h.engine.frame.flush()
  }
  if (end === 'drop') h.doc.body.dispatchEvent(new FakeEvent('pointerup', { clientX: 80 }))
  if (end === 'escape') {
    h.doc.body.dispatchEvent(new FakeEvent('keydown', { key: 'Escape', code: 'Escape' }))
  }
  expect(h.abort.signal.aborted).toBe(true)
  expect(old.isConnected).toBe(false)
  expect(h.frameOf('one').contains(one.mount)).toBe(true)
  expect(h.frameOf('two').contains(two.mount)).toBe(true)
  expect(h.layoutApplied).toBe(1)
  expect(h.clock.tick()).toBe(0)
  expect(h.log.reports).toEqual([])
  expect(old.pointerCaptures).toEqual([])
  if (end !== 'layout') expect(h.engine.frame.get()).toBe(before)
  takeTitle(h)
  h.doc.body.dispatchEvent(new FakeEvent('pointerup', { clientX: 90 }))
  expect(h.held).toBeNull()
  next.abort()
  expect(one.mount.parentElement).toBeNull()
  expect(two.mount.parentElement).toBeNull()
})

function rebind(h: ViewHarness) {
  h.output.present({ ...defaultWindowParts, pageKeys: true, footer: fakeFooter(h) }, h.abort.signal)
}

test('a reentrant layout drawn by the next presentation stays in place', () => {
  const h = createViews({
    onWindowHeld(id) {
      if (id !== null) return
      h.presentation.abort()
      h.engine.run([{ kind: Cmd.SetViewport, output: MAIN_OUTPUT, viewport: MOBILE_VIEWPORT }])
      h.engine.frame.flush()
      rebind(h)
    },
  })
  h.mount(addTerminal('one'))
  h.mount(addTerminal('two'))
  takeTitle(h)
  h.engine.run([{ kind: Cmd.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Tiling }])
  h.engine.frame.flush()
  expectApp(h, 'two')
  h.abort.abort()
})

test.each([false, true])(
  'abort inside the first card picture, immediate replacement = %o',
  (replace) => {
    const h = phone('one')
    const { mount: client } = h.mount(addTerminal('two'))
    h.presentation.abort()
    const owner = new AbortController()
    const picture = h.doc.createElement('div')
    const covers: boolean[] = []
    let pictures = 0
    const footer = {
      height: () => 0,
      picture() {
        pictures++
        owner.abort()
        if (replace) rebind(h)
        client.focus()
        return element(picture)
      },
      cover: (covered: boolean) => covers.push(covered),
    }
    h.output.present({ ...defaultWindowParts, pageKeys: true, footer }, owner.signal)
    expect(h.views.toggleOverview()).toBe(true)
    expect(pictures).toBe(1)
    expect(covers).not.toContain(true)
    expect(picture.parentElement).toBeNull()
    expect(h.doc.activeElement).toBe(client)
    if (!replace) rebind(h)
    expect(h.footer.covered).toBe(false)
    expectApp(h, 'two')
    for (const id of h.engine.windowIds) {
      const frame = h.frameOf(id)
      expect(frame.style.transform ?? '').toBe('')
      expect(frame.style.scale ?? '').toBe('')
      expect(frame.inert).toBe(false)
    }
    expect(h.clock.tick()).toBe(0)
    expect(h.views.toggleOverview()).toBe(true)
    expect(h.footer.covered).toBe(true)
    h.views.toggleOverview()
    settle(h)
    expectApp(h, 'two')
    h.abort.abort()
  },
)

test('a late height from a replaced footer never moves the new layer', () => {
  const h = phone('one')
  h.presentation.abort()
  const owner = new AbortController()
  let replacing = false
  const footer = {
    ...fakeFooter(h),
    height() {
      if (!replacing) return 0
      owner.abort()
      h.footer.height = 30
      rebind(h)
      return 90
    },
  }
  h.output.present({ ...defaultWindowParts, pageKeys: true, footer }, owner.signal)
  replacing = true
  const viewport = { ...MOBILE_VIEWPORT, height: 600 }
  h.engine.run([{ kind: Cmd.SetViewport, output: MAIN_OUTPUT, viewport }])
  h.engine.frame.flush()
  expect(h.root.children[0]!.style.bottom).toBe('-30px')
  expectApp(h, 'one')
  h.abort.abort()
})

const touch = { pointerType: 'touch', pointerId: 7 }

test('touch release on a retained title needs the original live press', () => {
  const h = createViews()
  const { mount } = h.mount(addTerminal('one'))
  h.mount(addTerminal('two'))
  const title = h.part('one', 'wos-win-bar')
  title.dispatchEvent(new FakeEvent('pointerdown', touch))
  h.presentation.abort()
  rebind(h)
  title.dispatchEvent(new FakeEvent('pointermove', { ...touch, buttons: 1 }))
  expect(h.views.adopt('one', null)).toBe(false)
  title.dispatchEvent(new FakeEvent('pointerup', touch))
  expect(h.engine.focusedId).toBe('two')
  expect(h.doc.defaultView.pendingTimers).toBe(0)
  mount.dispatchEvent(new FakeEvent('click', { detail: 1 }))
  expect(h.engine.focusedId).toBe('two')
  h.part('two', 'wos-win-bar').dispatchEvent(new FakeEvent('pointerdown', touch))
  title.dispatchEvent(new FakeEvent('pointerup', touch))
  expect(h.engine.focusedId).toBe('two')
  title.dispatchEvent(new FakeEvent('pointerdown', touch))
  title.dispatchEvent(new FakeEvent('pointerup', { ...touch, pointerId: 8, isPrimary: false }))
  expect(h.engine.focusedId).toBe('two')
  title.dispatchEvent(new FakeEvent('pointerup', touch))
  expect(h.engine.focusedId).toBe('one')
  h.abort.abort()
})

test.each(['before release', 'after release'])(
  'a retained control ignores a click after swap %s',
  (when) => {
    const h = createViews()
    h.mount(addTerminal('one'))
    const close = h.part('one', 'wos-win-close')
    const click = () => close.dispatchEvent(new FakeEvent('click', { detail: 1 }))
    close.dispatchEvent(new FakeEvent('pointerdown', touch))
    if (when === 'after release') close.dispatchEvent(new FakeEvent('pointerup', touch))
    h.presentation.abort()
    h.output.present(
      {
        ...defaultWindowParts,
        footer: fakeFooter(h),
        frame: ({ bar, bind }) => {
          bar.append(element(close))
          bind.close(element(close))
          return { update() {}, dispose: () => close.remove() }
        },
      },
      h.abort.signal,
    )
    expect(close.isConnected).toBe(true)
    if (when === 'before release') close.dispatchEvent(new FakeEvent('pointerup', touch))
    click()
    expect(h.log.closes).toEqual([])
    close.dispatchEvent(new FakeEvent('pointerdown', touch))
    close.dispatchEvent(new FakeEvent('pointercancel', touch))
    click()
    expect(h.log.closes).toEqual([])
    close.click()
    expect(h.log.closes).toEqual(['one'])
    close.dispatchEvent(new FakeEvent('pointerdown', touch))
    close.dispatchEvent(new FakeEvent('pointerup', touch))
    click()
    expect(h.log.closes).toEqual(['one', 'one'])
    h.abort.abort()
  },
)
