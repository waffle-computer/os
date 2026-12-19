import { expect, test } from 'bun:test'
import {
  LayoutMode,
  MAIN_OUTPUT,
  ResizeEdge,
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
