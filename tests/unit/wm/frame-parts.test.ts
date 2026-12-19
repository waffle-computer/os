import { expect, test } from 'bun:test'
import {
  LayoutMode,
  MAIN_OUTPUT,
  ResizeEdge,
  WindowKind,
  WmCommandKind as Cmd,
  type FrameBuilder,
  type FrameContext,
  type WmParts,
} from '../../../src/wm'
import { defaultWindowParts } from '../../../src/wm/defaults'
import { FakeEvent, type FakeElement } from './fake-dom'
import {
  addTerminal,
  addWayland,
  commitSize,
  createViews,
  fakeFooter,
  placeAt,
  rectOf,
  type ViewHarness,
} from './harness'

const asElement = (el: FakeElement) => el as unknown as HTMLElement
const asFake = (el: HTMLElement) => el as unknown as FakeElement
const COMMAND = 'frame.test'
const SCOPE = { bindings: [{ keys: 'F8', command: COMMAND }] }

function replace(h: ViewHarness, parts: Partial<WmParts>, controller = new AbortController()) {
  h.presentation.abort()
  const keys = h.output.present(
    { ...defaultWindowParts, footer: fakeFooter(h), ...parts },
    controller.signal,
  )
  return { keys, controller }
}

function contextOf(h: ViewHarness) {
  const contexts = new Map<string, FrameContext>()
  const binding = replace(h, {
    frame: (context) => {
      contexts.set(context.window.id, context)
      return { update() {}, dispose() {} }
    },
  })
  return { ...binding, context: (id: string) => contexts.get(id)! }
}

test('committed roles are bounded by their own slots and release by identity', () => {
  const h = createViews()
  const { canvas } = h.mount(addTerminal('a'))
  h.mount(addTerminal('b'))
  const { context, controller } = contextOf(h)
  const { bind, bar } = context('a')
  const button = h.doc.createElement('button')
  const icon = h.doc.createElement('span')
  button.append(icon)
  const action = asElement(button)
  expect(() => bind.close(action)).toThrow()
  bar.append(action)
  const remove = bind.control(action)
  expect(() => bind.close(action)).toThrow()
  expect(() => bind.edge(action, ResizeEdge.Right)).toThrow()
  bind.title(bar)
  icon.dispatchEvent(new FakeEvent('focusin'))
  icon.dispatchEvent(new FakeEvent('dblclick'))
  expect(h.engine.focusedId).toBe('b')
  expect(h.engine.get('a')!.requested.maximized).toBe(false)
  remove()
  bind.close(action)
  remove()
  icon.click()
  expect(h.log.closes).toEqual(['a'])
  context('b').bar.append(action)
  icon.click()
  expect(h.log.closes).toEqual(['a'])

  // Guest markup and unrelated page content can never declare window actions.
  for (const el of [canvas, h.doc.createElement('button')]) {
    el.dataset.wmPart = 'close'
    el.dataset.windowId = 'b'
    if (el !== canvas) h.doc.body.append(el)
    el.click()
  }
  expect(h.log.closes).toEqual(['a'])
  controller.abort()
  expect(() => bind.control(bar)).toThrow()
  expect(() => context('a').keys.scope(bar, SCOPE)).toThrow()
  h.abort.abort()
})

test('one builder per mount and one initial update, including on a retained mount', () => {
  const h = createViews()
  const { mount } = h.mount(addTerminal('a'))
  const updates: string[] = []
  const frame: FrameBuilder = ({ window, signal }) => {
    updates.push('built ' + window.label)
    return {
      update: (view) => updates.push(view.label),
      dispose: () => updates.push(signal.aborted ? 'disposed' : 'live'),
    }
  }
  const first = replace(h, { frame })
  const body = mount.parentElement
  const rename = (title: string) => {
    h.engine.run([{ kind: Cmd.UpdateWindow, id: 'a', title }])
    h.engine.frame.flush()
  }
  rename('next')
  rename('next')
  first.controller.abort()
  rename('latest')
  const next = replace(h, { frame })
  expect(mount.parentElement).toBe(body)
  next.controller.abort()
  h.abort.abort()
  expect(updates).toEqual([
    'built a',
    'a',
    'next',
    'disposed',
    'built latest',
    'latest',
    'disposed',
  ])
})

test('a failed builder, duplicate role and aborted mount leave an empty slot for the next builder', () => {
  const h = createViews()
  h.mount(addTerminal('a'))
  const abort = new AbortController()
  const calls: string[] = []
  const bad: FrameBuilder = ({ bar, bind, keys, signal }) => {
    bind.title(bar)
    bar.append(bar.ownerDocument.createElement('button'))
    keys.scope(bar, SCOPE)
    signal.addEventListener('abort', () => calls.push('abort'))
    bind.close(bar)
    throw new Error('duplicate accepted')
  }
  expect(() => replace(h, { frame: bad })).toThrow('already bound')
  expect(calls).toEqual(['abort'])
  expect(h.views.keymap.label(COMMAND)).toBeNull()
  const interrupted: FrameBuilder = ({ bar, bind }) => {
    expect(asFake(bar).children).toHaveLength(0)
    bind.title(bar)
    abort.abort()
    return { update: () => calls.push('update'), dispose: () => calls.push('dispose') }
  }
  expect(() => replace(h, { frame: interrupted }, abort)).toThrow()
  expect(calls).toEqual(['abort', 'dispose'])
  replace(h, {})
  h.part('a', 'wos-win-close').click()
  expect(h.log.closes).toEqual(['a'])
  h.abort.abort()
})

test('an exit fade and a reused ID cannot keep an old shortcut or close action live', () => {
  const h = createViews()
  const { mount } = h.mount(addTerminal('same'))
  const { context, keys } = contextOf(h)
  const { bar, bind, signal } = context('same')
  bind.close(bar)
  const alias = h.doc.createElement('button')
  const scoped = context('same').keys.scope(bar, SCOPE)
  const remove = scoped.attach(asElement(alias))
  expect(keys.label(COMMAND)).toBe('F8')
  h.doc.defaultView.prefersReducedMotion = false
  h.onEffect = null
  h.engine.run([{ kind: Cmd.RemoveWindow, id: 'same' }])
  h.views.unregisterMount('same', asElement(mount))
  asFake(bar).click()
  expect(h.log.closes).toEqual([])
  h.engine.frame.flush()
  expect(asFake(bar).isConnected).toBe(true)
  expect(signal.aborted).toBe(true)
  expect(keys.label(COMMAND)).toBeNull()
  const fresh = keys.scope(asElement(alias), SCOPE)
  remove()
  expect(() => scoped.attach(bar)).toThrow()
  expect(() => keys.scope(asElement(alias), SCOPE)).toThrow()
  h.mount(addTerminal('same'))
  asFake(bar).click()
  expect(h.log.closes).toEqual([])
  fresh.dispose()
  expect(keys.label(COMMAND)).toBeNull()
  h.abort.abort()
})

test('a nested grip keeps the initial pointer anchor across a Wayland acknowledgement', () => {
  const h = createViews()
  const { canvas } = h.mount(addWayland('app', { width: 400, height: 300 }))
  const { context } = contextOf(h)
  const { bind, grips } = context('app')
  const grip = h.doc.createElement('div')
  const icon = h.doc.createElement('span')
  grip.append(icon)
  grips.append(asElement(grip))
  bind.edge(asElement(grip), ResizeEdge.Right)
  const start = rectOf(h, 'app')!
  icon.dispatchEvent(new FakeEvent('pointerdown', { button: 0, buttons: 1, clientX: 400 }))
  expect(grip.pointerCaptures).toEqual([1])
  const move = (clientX: number) => {
    canvas.dispatchEvent(new FakeEvent('pointermove', { buttons: 1, clientX }))
    h.clock.tick()
  }
  move(430)
  expect(h.log.configures.at(-1)!.width).toBe(430)
  commitSize(h, 'app', 430, 352)
  move(455)
  canvas.dispatchEvent(new FakeEvent('pointermove', { buttons: 1, clientX: 460 }))
  canvas.dispatchEvent(new FakeEvent('pointerup', { clientX: 460 }))
  expect(h.log.configures.at(-1)).toMatchObject({ width: 460, height: 352 })
  commitSize(h, 'app', 460, 352)
  h.clock.tick()
  expect(rectOf(h, 'app')).toEqual({ ...start, width: 460, height: start.height + 52 })
  expect(h.engine.interacting).toBe(false)
  h.abort.abort()
})

test('retiring from the first drag hint cannot capture, commit or call the painter again', () => {
  const h = createViews()
  for (const id of ['a', 'b']) h.mount(addTerminal(id))
  h.engine.run([{ kind: Cmd.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Tiling }])
  const owner = new AbortController()
  const calls: string[] = []
  replace(
    h,
    {
      dragHint: () => ({
        update(model) {
          calls.push(model ? 'show' : 'hide')
          if (model) owner.abort()
        },
        dispose: () => calls.push('dispose'),
      }),
    },
    owner,
  )
  h.part('b', 'wos-win-bar').dispatchEvent(new FakeEvent('pointerdown', { buttons: 1 }))
  h.doc.body.dispatchEvent(new FakeEvent('pointermove', { buttons: 1, clientX: 80 }))
  h.doc.body.dispatchEvent(new FakeEvent('pointerup'))
  h.clock.tick()
  expect(calls).toEqual(['hide', 'show', 'dispose'])
  expect(h.frameOf('b').pointerCaptures).toEqual([])
  expect(h.log.reports).toEqual([])
  expect(h.held).toBeNull()
  expect(h.clock.pending).toBe(0)
  h.abort.abort()
})

test('a drag hint that retires while clearing cannot commit a stale drop', () => {
  const h = createViews({ layout: LayoutMode.Tiling })
  for (const id of ['a', 'b']) h.mount(addTerminal(id))
  const owner = new AbortController()
  let offered = false
  replace(
    h,
    {
      dragHint: () => ({
        update(model) {
          if (model?.target) offered = true
          if (!model && offered) owner.abort()
        },
        dispose() {},
      }),
    },
    owner,
  )
  const position = { clientX: 250, clientY: 350 }
  h.part('b', 'wos-win-bar').dispatchEvent(
    new FakeEvent('pointerdown', { buttons: 1, clientX: 700 }),
  )
  h.doc.body.dispatchEvent(new FakeEvent('pointermove', { ...position, buttons: 1 }))
  h.doc.body.dispatchEvent(new FakeEvent('pointerup', position))
  expect(offered).toBe(true)
  expect(h.log.reports).toEqual([])
  expect(h.frameOf('b').style.transform).toBe('')
  expect(h.held).toBeNull()
  h.abort.abort()
})

test('only hosted controls start shortcuts and only the client lends a press for adoption', () => {
  const h = createViews()
  const { canvas } = h.mount(addWayland('app', { width: 400, height: 300 }))
  const { context, keys } = contextOf(h)
  const { bar, bind } = context('app')
  const outside = h.doc.createElement('input')
  const control = h.doc.createElement('input')
  h.doc.body.append(outside)
  bar.append(asElement(control))
  bind.title(bar)
  bind.control(asElement(control))
  const down = { code: 'Enter', key: 'Enter', altKey: true, shiftKey: true }
  for (const el of [h.doc.body, outside]) {
    expect(el.dispatchEvent(new FakeEvent('keydown', down))).toBe(true)
    expect(el.dispatchEvent(new FakeEvent('keyup', down))).toBe(true)
  }
  expect(h.newTerminals).toBe(0)
  control.dispatchEvent(new FakeEvent('keydown', down))
  expect(outside.dispatchEvent(new FakeEvent('keyup', down))).toBe(false)
  expect(h.newTerminals).toBe(1)
  for (const el of [outside, control]) {
    expect(el.dispatchEvent(new FakeEvent('pointerdown', { buttons: 1 }))).toBe(true)
    canvas.dispatchEvent(new FakeEvent('pointermove', { buttons: 1 }))
    expect(h.views.adopt('app', ResizeEdge.Right)).toBe(false)
    canvas.dispatchEvent(new FakeEvent('pointerup'))
  }
  const owner = new AbortController()
  const scope = keys.scope(asElement(outside), SCOPE, owner.signal)
  expect(keys.label(COMMAND)).toBe('F8')
  owner.abort()
  expect(keys.label(COMMAND)).toBeNull()
  expect(() => scope.attach(bar)).toThrow()
  h.abort.abort()
})

test('a title can retire the presentation when the new position is drawn on drop', () => {
  const h = createViews()
  h.mount(addTerminal('app'))
  const owner = new AbortController()
  const frame: FrameBuilder = ({ bar, bind, window }) => {
    bind.title(bar)
    return {
      update(view) {
        if (view.rect.x !== window.rect.x) owner.abort()
      },
      dispose() {},
    }
  }
  replace(h, { frame }, owner)
  const box = h.frameOf('app')
  const start = rectOf(h, 'app')!
  const down = { clientX: start.x + 60, clientY: start.y + 16, buttons: 1 }
  const to = { ...down, clientX: down.clientX + 40 }
  h.part('app', 'wos-win-bar').dispatchEvent(new FakeEvent('pointerdown', down))
  h.doc.body.dispatchEvent(new FakeEvent('pointermove', to))
  h.doc.body.dispatchEvent(new FakeEvent('pointerup', { ...to, buttons: 0 }))
  expect(owner.signal.aborted).toBe(true)
  replace(h, {})
  expect(rectOf(h, 'app')!.x).toBe(start.x + 40)
  expect(box.classList.contains('is-held')).toBe(false)
  expect(box.style.transform).toBe('')
  expect(h.held).toBeNull()
  h.abort.abort()
})

test('a role rebound on the same element cannot inherit a captured click', () => {
  const h = createViews()
  h.mount(addTerminal('app'))
  const { bar, bind } = contextOf(h).context('app')
  const button = h.doc.createElement('button')
  const icon = h.doc.createElement('span')
  button.append(icon)
  bar.append(asElement(button))
  const unbind = bind.close(asElement(button))
  const rebind = () => {
    h.root.removeEventListener('click', rebind, true)
    unbind()
    bind.maximize(asElement(button))
  }
  h.root.addEventListener('click', rebind, true)
  icon.click()
  expect(h.log.closes).toEqual([])
  expect(h.engine.get('app')!.requested.maximized).toBe(false)
  icon.click()
  expect(h.engine.get('app')!.requested.maximized).toBe(true)
  h.abort.abort()
})

test('a replacement title and scope survive the interrupted first update', () => {
  const h = createViews()
  h.mount(addTerminal('app'))
  const first = new AbortController()
  const calls: string[] = []
  const replacement: FrameBuilder = ({ bar, bind, keys }) => {
    bind.close(bar)
    keys.scope(bar, SCOPE)
    return { update: () => calls.push('current'), dispose: () => calls.push('retired') }
  }
  const frame: FrameBuilder = ({ bar, bind, keys }) => {
    bind.title(bar)
    keys.scope(bar, SCOPE)
    return {
      update() {
        first.abort()
        replace(h, { frame: replacement })
      },
      dispose: () => calls.push('old'),
    }
  }
  expect(() => replace(h, { frame }, first)).toThrow(DOMException)
  expect(calls).toEqual(['old', 'current'])
  expect(h.views.keymap.label(COMMAND)).toBe('F8')
  h.part('app', 'wos-win-bar').click()
  expect(h.log.closes).toEqual(['app'])
  h.abort.abort()
  expect(calls).toEqual(['old', 'current', 'retired'])
  expect(h.views.keymap.label(COMMAND)).toBeNull()
})

test.each([false, true])(
  'the first title can abort on entering Scrolling, immediate replacement = %o',
  (immediate) => {
    const h = createViews()
    const stale = h.mount(addTerminal('old')).mount
    h.mount(addTerminal('first'))
    h.mount(addTerminal('middle'))
    const last = h.mount(addTerminal('last')).mount
    const owner = new AbortController()
    let changed = false
    const frame: FrameBuilder = ({ window }) => ({
      update() {
        if (!changed || window.id !== 'first') return
        owner.abort()
        if (immediate) replace(h, {})
      },
      dispose() {},
    })
    replace(h, { frame }, owner)
    h.onEffect = null
    changed = true
    h.engine.run([
      { kind: Cmd.RemoveWindow, id: 'old' },
      { kind: Cmd.SetLayout, output: MAIN_OUTPUT, layout: LayoutMode.Scrolling },
    ])
    h.views.unregisterMount('old', asElement(stale))
    const layer = h.root.children[0]!
    // The scrolling stylesheet would animate a non-instant scroll past the handoff.
    const scroll = layer.scrollTo.bind(layer)
    layer.scrollTo = (options) => {
      if (options.behavior === 'instant') scroll(options)
    }
    const target = h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.scrollLeft!
    expect(target).toBeGreaterThan(0)
    const { x, y, width } = rectOf(h, 'last')!
    const check = () => {
      const place = h.views.placeOf('last')
      expect(owner.signal.aborted).toBe(true)
      expect(h.engine.focusedId).toBe('last')
      expect(layer.scrollLeft).toBe(target)
      expect(place).toEqual({ now: { x: x - target, y }, atRest: { x: x - target, y } })
      expect(h.frameOf('last').style.width).toBe(width + 'px')
      expect(h.frameOf('last').contains(last)).toBe(true)
      expect(h.views.placeOf('old')).toBeNull()
      expect(stale.isConnected).toBe(false)
    }
    check()
    if (!immediate) replace(h, {})
    check()
    h.part('last', 'wos-win-close').click()
    expect(h.log.closes).toEqual(['last'])
    h.abort.abort()
  },
)

test('a retiring disposer can present the same ID with a new mount exactly once', () => {
  const h = createViews()
  const add = addTerminal('app')
  const old = h.mount(add).mount
  const calls: string[] = []
  const owner = new AbortController()
  const next: FrameBuilder = ({ bar, bind }) => {
    calls.push('mount')
    bind.close(bar)
    return { update() {}, dispose: () => calls.push('dispose') }
  }
  replace(
    h,
    {
      frame: () => ({
        update() {},
        dispose() {
          calls.push('retire')
          owner.abort()
          replace(h, { frame: next })
        },
      }),
    },
    owner,
  )
  h.onEffect = null
  h.engine.run([{ kind: Cmd.RemoveWindow, id: add.id }])
  h.views.unregisterMount(add.id, asElement(old))
  const { mount } = h.mount(add)
  const frames = h.root.children[0]!.children.filter((el) => el.dataset.windowId === add.id)
  expect(frames).toHaveLength(1)
  expect(frames[0]!.contains(mount)).toBe(true)
  expect(old.isConnected).toBe(false)
  expect(calls).toEqual(['retire', 'mount'])
  h.views.unregisterMount(add.id, asElement(old))
  h.part(add.id, 'wos-win-bar').click()
  expect(h.log.closes).toEqual([add.id])
  h.abort.abort()
  expect(mount.parentElement).toBeNull()
  expect(calls).toEqual(['retire', 'mount', 'dispose'])
})

function expectNoPickup(h: ViewHarness, pointerType = 'mouse') {
  expect(h.held).toBeNull()
  expect(h.frameOf('app').pointerCaptures).toEqual([])
  h.doc.body.dispatchEvent(new FakeEvent('pointerup', { clientX: 60, pointerType }))
  expect(h.log.reports).toEqual([])
}

test.each(['mouse', 'touch'])(
  'a pending %s drag loses a title rebound as a control',
  (pointerType) => {
    const h = createViews()
    h.mount(addTerminal('app'))
    const { bar, bind } = contextOf(h).context('app')
    const unbind = bind.title(bar)
    const original = rectOf(h, 'app')
    asFake(bar).dispatchEvent(new FakeEvent('pointerdown', { buttons: 1, pointerType }))
    unbind()
    bind.control(bar)
    if (pointerType === 'touch') h.doc.defaultView.runTimers()
    h.doc.body.dispatchEvent(new FakeEvent('pointermove', { buttons: 1, clientX: 60, pointerType }))
    expectNoPickup(h, pointerType)
    expect(rectOf(h, 'app')).toEqual(original)
    h.abort.abort()
  },
)

test('a title released by the activation flush cannot lift its window', () => {
  const h = createViews()
  h.mount(addTerminal('app'))
  let changed = false
  const frame: FrameBuilder = ({ bar, bind }) => {
    const unbind = bind.title(bar)
    return {
      update(view) {
        if (view.label !== 'changed') return
        changed = true
        unbind()
        bind.title(bar)
      },
      dispose() {},
    }
  }
  replace(h, { frame })
  h.part('app', 'wos-win-bar').dispatchEvent(new FakeEvent('pointerdown', { buttons: 1 }))
  h.engine.run([{ kind: Cmd.UpdateWindow, id: 'app', title: 'changed' }])
  expect(changed).toBe(false)
  h.doc.body.dispatchEvent(new FakeEvent('pointermove', { buttons: 1, clientX: 60 }))
  expect(changed).toBe(true)
  expectNoPickup(h)
  h.abort.abort()
})

test.each([false, true])(
  'an adopted move cannot lift a replacement mount, flushed = %o',
  (flush) => {
    const h = createViews()
    const add = addWayland('app', { width: 400, height: 300 })
    const { mount, canvas } = h.mount(add)
    canvas.dispatchEvent(new FakeEvent('pointerdown', { buttons: 1 }))
    expect(h.views.adopt(add.id, null)).toBe(true)
    h.onEffect = null
    h.engine.run([{ kind: Cmd.RemoveWindow, id: add.id }])
    h.views.unregisterMount(add.id, asElement(mount))
    const next = h.doc.createElement('div')
    h.views.registerMount(add.id, asElement(next))
    h.engine.run([add])
    if (flush) h.engine.frame.flush()
    h.doc.body.dispatchEvent(new FakeEvent('pointermove', { buttons: 1, clientX: 60 }))
    expect(h.held).toBeNull()
    h.engine.frame.flush()
    expect(h.frameOf(add.id).contains(next)).toBe(true)
    expect(h.frameOf(add.id).pointerCaptures).toEqual([])
    h.doc.body.dispatchEvent(new FakeEvent('pointerup', { clientX: 60 }))
    expect(h.log.reports).toEqual([])
    h.abort.abort()
  },
)

test('unregister retires a focused background shortcut before the exit paint', () => {
  const h = createViews()
  const { mount } = h.mount(addTerminal('background'))
  h.mount(addTerminal('front'))
  const { context, keys } = contextOf(h)
  const { bar, bind, signal, keys: frameKeys } = context('background')
  const counter = h.doc.createElement('button')
  bar.append(asElement(counter))
  bind.control(asElement(counter))
  let clicks = 0
  frameKeys.scope(asElement(counter), {
    ...SCOPE,
    commands: {
      [COMMAND]: () => {
        clicks++
      },
    },
  })
  const press = () => {
    for (const type of ['keydown', 'keyup'])
      counter.dispatchEvent(new FakeEvent(type, { key: 'F8', code: 'F8' }))
  }
  counter.focus()
  press()
  expect(clicks).toBe(1)
  expect(h.engine.focusedId).toBe('front')
  h.doc.defaultView.prefersReducedMotion = false
  const box = h.frameOf('background')
  h.onEffect = null
  h.engine.run([{ kind: Cmd.RemoveWindow, id: 'background' }])
  h.views.unregisterMount('background', asElement(mount))
  press()
  expect(clicks).toBe(1)
  expect(signal.aborted).toBe(true)
  expect(keys.label(COMMAND)).toBeNull()
  expect(counter.isConnected).toBe(true)
  h.engine.frame.flush()
  expect(counter.isConnected).toBe(true)
  box.animations.at(-1)!.finish()
  expect(counter.isConnected).toBe(false)
  h.abort.abort()
})

test('the same client element registered again before paint receives fresh bindings', () => {
  const h = createViews()
  const add = addTerminal('app')
  const { mount } = h.mount(add)
  const { context } = contextOf(h)
  const previous = context(add.id)
  previous.bind.close(previous.bar)
  h.onEffect = null
  h.engine.run([{ kind: Cmd.RemoveWindow, id: add.id }])
  h.views.unregisterMount(add.id, asElement(mount))
  h.views.registerMount(add.id, asElement(mount))
  h.engine.run([add])
  h.engine.frame.flush()
  const current = context(add.id)
  expect(current.signal.aborted).toBe(false)
  expect(current.signal).not.toBe(previous.signal)
  current.bind.close(current.bar)
  asFake(current.bar).click()
  expect(h.log.closes).toEqual([add.id])
  h.abort.abort()
})

test('a title retired in the pickup callback cannot capture or drop', () => {
  const held: (string | null)[] = []
  let release: () => void
  const h = createViews({
    onWindowHeld(id) {
      held.push(id)
      if (id) release()
    },
  })
  h.mount(addTerminal('app'))
  const { bar, bind } = contextOf(h).context('app')
  release = bind.title(bar)
  asFake(bar).dispatchEvent(new FakeEvent('pointerdown', { buttons: 1 }))
  h.doc.body.dispatchEvent(new FakeEvent('pointermove', { buttons: 1, clientX: 60 }))
  expect(held).toEqual(['app', null])
  expectNoPickup(h)
  h.abort.abort()
})

test('cancelling pickup never builds a replacement from the last delivered window', () => {
  const h = createViews({
    onWindowHeld(id) {
      if (!id) return
      h.engine.run([{ kind: Cmd.RemoveWindow, id }])
      h.views.unregisterMount(id, asElement(mount))
      h.views.registerMount(id, asElement(next))
      h.engine.run([addWayland(id, { width: 400, height: 300 })])
    },
  })
  const { mount } = h.mount(addTerminal('app'))
  const next = h.doc.createElement('div')
  const builds: string[] = []
  replace(h, {
    frame(context) {
      builds.push(context.window.kind)
      return defaultWindowParts.frame(context)
    },
  })
  const original = h.frameOf('app')
  h.onEffect = null
  h.part('app', 'wos-win-bar').dispatchEvent(new FakeEvent('pointerdown', { buttons: 1 }))
  h.doc.body.dispatchEvent(new FakeEvent('pointermove', { buttons: 1, clientX: 60 }))
  expect(original.pointerCaptures).toEqual([])
  h.engine.frame.flush()
  const frame = h.frameOf('app')
  expect(builds).toEqual([WindowKind.Terminal, WindowKind.Wayland])
  expect(frame.contains(next)).toBe(true)
  expect(frame.dataset.windowKind).toBe(WindowKind.Wayland)
  expect(frame.classList.contains('wayland-window')).toBe(true)
  expect(h.part('app', 'wayland-close')).not.toBeNull()
  expect(frame.findFirst((el) => el.classList.contains('wos-win-fullscreen'))).toBeNull()
  expectNoPickup(h)
  h.abort.abort()
})

test('a nested title flush reports the move that triggered it exactly once', () => {
  const h = createViews()
  h.mount(addTerminal('app'))
  h.onEffect = null
  const target = { x: 92, y: 84 }
  replace(h, {
    frame: () => ({
      update(view) {
        if (view.rect.x !== target.x || view.label === 'moved') return
        h.engine.run([{ kind: Cmd.UpdateWindow, id: view.id, title: 'moved' }])
        expect(h.views.placeOf(view.id)?.now).toEqual(target)
      },
      dispose() {},
    }),
  })
  const before = h.layoutApplied
  h.engine.run([placeAt('app', target.x, target.y)])
  h.engine.frame.flush()
  expect(h.engine.frame.get().windows.get('app')?.label).toBe('moved')
  expect(h.layoutApplied).toBe(before + 1)
  h.abort.abort()
})
