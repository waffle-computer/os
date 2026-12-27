import { expect, test } from 'bun:test'
import {
  KeyForwardResult,
  LayerKind,
  ResizeEdge,
  WmCommandKind,
  WmShortcut,
  type LayerEntry,
} from '../../../src/wm'
import { defaultWindowParts } from '../../../src/wm/defaults'
import { FakeEvent, type FakeElement, type FakeEventInit } from './fake-dom'
import {
  addTerminal,
  addWayland,
  createViews,
  fakeFooter,
  rectOf,
  type ViewHarness,
} from './harness'
import {
  card,
  expectApp,
  find,
  HANDLE_Y,
  holdHandle,
  lift,
  MID_X,
  overviewOpen,
  phone,
  pickUp,
  settle,
  swipe,
} from './phone-harness'

const chord = { altKey: true, shiftKey: true, code: 'Enter', key: 'Enter' }
const mouse = { pointerType: 'mouse', buttons: 1 }
const outside: LayerEntry = {
  id: 'background',
  kind: LayerKind.Launcher,
  parentId: null,
  connectionGen: null,
  holdsFocus: false,
  dismissOnEscape: true,
  dismissOnOutside: true,
}

function dispatch(node: FakeElement, type: string, init?: FakeEventInit): FakeEvent {
  const event = new FakeEvent(type, init)
  node.dispatchEvent(event)
  return event
}

function lockControls(h: ViewHarness) {
  const root = h.doc.createElement('div')
  const button = h.doc.createElement('button')
  root.append(button)
  h.root.append(root)
  const lock = () => h.views.setExclusiveInput(root as unknown as HTMLElement)
  const unlock = () => h.views.setExclusiveInput(null)
  return { lock, unlock, button }
}

test('native lock controls receive keys and clicks without dispatching WM or hosted commands', () => {
  const h = createViews()
  h.mount(addTerminal('one'))
  const doc = h.doc as unknown as Document
  const { lock, unlock, button } = lockControls(h)
  const host: string[] = []
  const native: string[] = []
  h.views.keys(doc)!.scope(h.root as unknown as HTMLElement, {
    bindings: [{ keys: 'F8', command: 'host.action' }],
    commands: {
      'host.action': () => {
        host.push('action')
      },
    },
  })
  for (const type of ['keydown', 'keyup', 'pointerdown', 'click'])
    button.addEventListener(type, (event) => native.push(event.type))
  h.engine.run([{ kind: WmCommandKind.OpenLayer, layer: outside }])
  button.focus()
  lock()
  for (const init of [
    chord,
    { key: 'F8', code: 'F8' },
    { key: 'Escape', code: 'Escape' },
    { key: 'Tab', code: 'Tab' },
  ]) {
    expect(dispatch(button, 'keydown', init).defaultPrevented).toBe(false)
    expect(dispatch(button, 'keyup', init).defaultPrevented).toBe(false)
  }
  dispatch(button, 'pointerdown', mouse)
  button.click()
  expect(native).toEqual([
    'keydown',
    'keyup',
    'keydown',
    'keyup',
    'keydown',
    'keyup',
    'keydown',
    'keyup',
    'pointerdown',
    'click',
  ])
  expect(host).toEqual([])
  expect(h.views.executeCommand(doc, WmShortcut.NewTerminal, null)).toBe(false)
  expect(h.views.executeCommand(doc, WmShortcut.CloseFocused, 'one')).toBe(false)
  expect(h.engine.layers).toEqual([outside])
  expect(h.newTerminals).toBe(0)
  expect(h.log.closes).toEqual([])
  unlock()
  dispatch(button, 'keydown', { key: 'F8', code: 'F8' })
  expect(host).toEqual(['action'])
  dispatch(button, 'keydown', chord)
  expect(h.newTerminals).toBe(1)
  dispatch(button, 'pointerdown', mouse)
  expect(h.engine.layers).toEqual([])
  h.abort.abort()
})

test('locking releases client keys, cancels a partial chord and blocks input to the old target', () => {
  const h = createViews()
  const { canvas } = h.mount(addWayland('app', { width: 400, height: 300 }))
  const { lock, unlock } = lockControls(h)
  const calls: string[] = []
  h.client = {
    acceptsInput: () => true,
    ownsImeField: () => false,
    keyDown(event) {
      calls.push(event.code)
      return KeyForwardResult.Consumed
    },
    keyUp(event) {
      calls.push(event.code)
      return true
    },
    blur: () => calls.push('blur'),
  }
  h.views
    .keys(h.doc as unknown as Document)!
    .addKeymap([{ keys: 'F6 F7', command: WmShortcut.NewTerminal }])
  canvas.focus()
  const held = { code: 'KeyA', key: 'a' }
  dispatch(canvas, 'keydown', held)
  expect(dispatch(canvas, 'keydown', { key: 'F6', code: 'F6' }).defaultPrevented).toBe(true)
  lock()
  lock()
  const leaked: string[] = []
  for (const type of ['keydown', 'keyup', 'pointerdown', 'wheel', 'click']) {
    canvas.addEventListener(type, () => leaked.push(type))
    expect(dispatch(canvas, type, held).defaultPrevented).toBe(true)
  }
  expect(calls).toEqual(['KeyA', 'blur'])
  expect(leaked).toEqual([])
  unlock()
  dispatch(canvas, 'keydown', { key: 'F7', code: 'F7' })
  expect(calls).toEqual(['KeyA', 'blur', 'F7'])
  expect(h.newTerminals).toBe(0)
  h.abort.abort()
})

test.each(['wos-win-bar', 'wos-resize-se'])(
  'lock abandons capture and pending movement on %s',
  (part) => {
    const h = createViews()
    h.mount(addTerminal('one'))
    const { canvas } = h.mount(addTerminal('two'))
    const { lock, unlock } = lockControls(h)
    const before = rectOf(h, 'two')
    const handle = h.part('two', part)
    dispatch(handle, 'pointerdown', mouse)
    dispatch(h.doc.body, 'pointermove', { ...mouse, clientX: 50 })
    expect(h.held === 'two' || h.engine.interacting).toBe(true)
    lock()
    expect(h.held).toBeNull()
    expect(h.engine.interacting).toBe(false)
    expect(handle.pointerCaptures).toEqual([])
    expect(h.frameOf('two').pointerCaptures).toEqual([])
    dispatch(h.part('one', 'wos-win-bar'), 'pointerdown', mouse)
    dispatch(h.part('one', 'wos-win-body'), 'focusin')
    h.part('one', 'wos-win-close').click()
    dispatch(canvas, 'pointerdown', mouse)
    expect(h.views.adopt('two', ResizeEdge.Right)).toBe(false)
    h.clock.tick()
    unlock()
    expect(h.views.adopt('two', null)).toBe(false)
    dispatch(h.doc.body, 'pointerup', { pointerType: 'mouse', clientX: 100 })
    expect(rectOf(h, 'two')).toEqual(before)
    expect(h.engine.focusedId).toBe('two')
    expect(h.log.closes).toEqual([])
    expect(h.log.reports).toEqual([])
    dispatch(h.part('one', 'wos-win-bar'), 'pointerdown', mouse)
    expect(h.engine.focusedId).toBe('one')
    h.abort.abort()
  },
)

test('a pending touch hold and a client press cannot resume after unlock', () => {
  const h = createViews()
  const { canvas } = h.mount(addTerminal('one'))
  const { lock, unlock } = lockControls(h)
  dispatch(h.part('one', 'wos-win-bar'), 'pointerdown', { pointerType: 'touch' })
  expect(h.doc.defaultView.pendingTimers).toBeGreaterThan(0)
  lock()
  unlock()
  h.doc.defaultView.runTimers()
  expect(h.held).toBeNull()
  dispatch(canvas, 'pointerdown', mouse)
  lock()
  unlock()
  expect(h.views.adopt('one', null)).toBe(false)
  h.abort.abort()
})

test('a phone handle drag is abandoned and another swipe cannot start while locked', () => {
  const h = phone('one', 'two')
  const { lock, unlock } = lockControls(h)
  const from = { x: MID_X, y: HANDLE_Y }
  const to = { x: MID_X, y: 200 }
  holdHandle(h, to)
  lock()
  lift(h, to)
  settle(h)
  expectApp(h, 'two')
  expect(h.views.toggleOverview()).toBe(false)
  const handle = find(h, 'wos-home-handle')
  swipe(h, handle, from, to, 200)
  settle(h)
  expectApp(h, 'two')
  unlock()
  swipe(h, handle, from, to, 200)
  settle(h)
  expect(overviewOpen(h)).toBe(true)
  h.abort.abort()
})

test('locking during a phone card hold discards the drag and blocks card activation', () => {
  const h = phone('one', 'two')
  const { lock, unlock } = lockControls(h)
  h.views.toggleOverview()
  settle(h)
  pickUp(h, 'two')
  lock()
  card(h, 'one').click()
  settle(h)
  expect(overviewOpen(h)).toBe(true)
  unlock()
  lift(h, { x: 30, y: 300 })
  settle(h)
  expect(h.log.reports).toEqual([])
  expect(h.log.closes).toEqual([])
  expect(overviewOpen(h)).toBe(true)
  h.abort.abort()
})

test('replacing a presentation while locked preserves exclusivity and releases the old listeners', () => {
  const h = createViews()
  const { lock, unlock } = lockControls(h)
  lock()
  h.presentation.abort()
  expect(h.doc.body.listenerCount('wheel')).toBe(0)
  h.output.present({ ...defaultWindowParts, pageKeys: true, footer: fakeFooter(h) }, h.abort.signal)
  dispatch(h.doc.body, 'keydown', chord)
  expect(h.newTerminals).toBe(0)
  unlock()
  dispatch(h.doc.body, 'keydown', chord)
  expect(h.newTerminals).toBe(1)
  h.abort.abort()
  expect(h.doc.body.listenerCount('wheel')).toBe(0)
})
