import { defaultWindowParts } from '../../../src/wm/defaults'
import { expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  MAIN_OUTPUT,
  OVERVIEW_LAYER,
  WmCommandKind as Cmd,
  WmViews,
  WindowStateKey,
  type WmOutput,
} from '../../../src/wm'
import { FakeDocument, FakeEvent, type FakeElement } from './fake-dom'
import { addTerminal, createViews, fakeFooter, type ViewHarness } from './harness'
import { animatedOverview, expectApp, find, phone, pickUp, step } from './phone-harness'

const element = (node: FakeElement) => node as unknown as HTMLElement
const boundKeys = (h: ViewHarness) => h.views.keys(h.doc as unknown as Document)

function present(h: ViewHarness, output: WmOutput = h.output) {
  const abort = new AbortController()
  const keys = output.present(
    { ...defaultWindowParts, pageKeys: true, footer: fakeFooter(h) },
    abort.signal,
  )
  expect(boundKeys(h)).toBe(keys)
  return { keys, abort }
}

function newTerminal(h: Pick<ViewHarness, 'doc'>) {
  const press = { code: 'Enter', key: 'Enter', altKey: true, shiftKey: true }
  h.doc.body.dispatchEvent(new FakeEvent('keydown', press))
  h.doc.body.dispatchEvent(new FakeEvent('keyup', press))
}

test('reserve the document and engine output independently, even between presentations', () => {
  const h = createViews()
  const other = createViews()
  const sameEngine = new WmViews({
    engine: h.engine,
    clock: h.clock,
    client: () => null,
    onNewTerminal: () => {},
    onToggleConsole: () => {},
    onToggleOverview: () => false,
    onLayoutApplied: () => {},
    onWindowHeld: () => {},
  })
  const next = new AbortController()
  const root = element(h.doc.createElement('div'))
  const elsewhere = element(new FakeDocument().createElement('div'))
  const keys = boundKeys(h)
  const attach = (views: WmViews, id: string, target: HTMLElement) =>
    views.attachOutput(id, target, next.signal)
  expect(() => attach(h.views, MAIN_OUTPUT, elsewhere)).toThrow()
  expect(() => attach(h.views, 'second', root)).toThrow()
  expect(() => attach(other.views, 'second', root)).toThrow()
  expect(() => attach(sameEngine, MAIN_OUTPUT, elsewhere)).toThrow()
  expect(() => present(h)).toThrow()
  expect(boundKeys(h)).toBe(keys)
  expect(root.children.length + elsewhere.children.length).toBe(0)
  h.presentation.abort()
  expect(() => attach(h.views, 'second', root)).toThrow()
  expect(() =>
    h.output.present(
      { ...defaultWindowParts, pageKeys: true, footer: fakeFooter(h) },
      h.presentation.signal,
    ),
  ).toThrow()
  h.abort.abort()
  expect(() => h.views.attachOutput(MAIN_OUTPUT, root, h.abort.signal)).toThrow()
  expect(() => present(h)).toThrow()
  const output = attach(h.views, MAIN_OUTPUT, root)
  present(h, output)
  newTerminal(h)
  expect(h.newTerminals).toBe(1)
  next.abort()
  other.abort.abort()
})

test('an old signal and a retired key table cannot strip or modify the next binding', () => {
  const h = createViews()
  const keys = boundKeys(h)!
  const table = [{ keys: 'Alt+Y', command: 'notes' }]
  const remove = keys.addKeymap(table)
  expect(keys.label('notes')).toBeTruthy()
  h.abort.abort()
  expect(boundKeys(h)).toBeUndefined()
  expect(() => keys.addKeymap(table)).toThrow()
  const lifetime = new AbortController()
  const output = h.views.attachOutput(MAIN_OUTPUT, element(h.root), lifetime.signal)
  const fresh = present(h, output)
  expect(fresh.keys.label('notes')).toBeNull()
  fresh.keys.addKeymap(table)
  h.presentation.abort()
  remove()
  expect(fresh.keys.label('notes')).toBeTruthy()
  expect(boundKeys(h)).toBe(fresh.keys)
  newTerminal(h)
  fresh.abort.abort()
  newTerminal(h)
  expect(h.newTerminals).toBe(1)
  lifetime.abort()
})

test('the first footer measurement can abort and replace its own presentation', () => {
  const h = phone('one')
  h.presentation.abort()
  const attempt = new AbortController()
  let replacement: ReturnType<typeof present> | undefined
  const footer = {
    ...fakeFooter(h),
    height() {
      const old = boundKeys(h)!
      attempt.abort()
      expect(boundKeys(h)).toBeUndefined()
      h.footer.height = 30
      const current = present(h)
      expect(current.keys).not.toBe(old)
      replacement = current
      return 90
    },
  }
  expect(() =>
    h.output.present({ ...defaultWindowParts, pageKeys: true, footer }, attempt.signal),
  ).toThrow(DOMException)
  expect(replacement).toBeDefined()
  expect(boundKeys(h)).toBe(replacement!.keys)
  newTerminal(h)
  expect(h.newTerminals).toBe(1)
  expect(h.root.children[0]!.style.bottom).toBe('-30px')
  expect(() => present(h)).toThrow('Output already presented')
  expect(h.views.toggleOverview()).toBe(true)
  expect(h.footer.covered).toBe(true)
  replacement!.abort.abort()
  expect(h.footer.covered).toBe(false)
  expect(boundKeys(h)).toBeUndefined()
  h.abort.abort()
})

test('the output stays reserved until the old footer finishes teardown', () => {
  const h = phone('one')
  h.presentation.abort()
  const owner = new AbortController()
  let rejected: unknown
  const footer = {
    ...fakeFooter(h),
    cover(covered: boolean) {
      if (covered) return
      try {
        present(h)
      } catch (error) {
        rejected = error
      }
    },
  }
  h.output.present({ ...defaultWindowParts, pageKeys: true, footer }, owner.signal)
  h.views.toggleOverview()
  owner.abort()
  expect(rejected).toEqual(new Error('Output already presented'))
  present(h)
  expectApp(h, 'one')
  h.abort.abort()
})

test('failed initial rendering unwinds the presentation and leaves a usable output', () => {
  const h = phone('one')
  h.presentation.abort()
  const footer = {
    ...fakeFooter(h),
    height: () => {
      throw new Error('no footer')
    },
  }
  const attempt = new AbortController()
  expect(() =>
    h.output.present({ ...defaultWindowParts, pageKeys: true, footer }, attempt.signal),
  ).toThrow('no footer')
  expect(boundKeys(h)).toBeUndefined()
  const live = present(h)
  attempt.abort()
  expect(boundKeys(h)).toBe(live.keys)
  expectApp(h, 'one')
  h.abort.abort()
})

test('a different mount replaces an identical window before a batched frame is delivered', () => {
  const h = createViews()
  const add = addTerminal('same')
  const old = h.mount(add).mount
  const stale = h.frameOf(add.id)
  const next = h.doc.createElement('div')
  expect(() => h.views.registerMount(add.id, element(next))).toThrow()
  expect(() => h.views.registerMount('different', element(old))).toThrow()
  h.onEffect = null
  h.engine.run([{ kind: Cmd.RemoveWindow, id: add.id }])
  h.views.unregisterMount(add.id, element(old))
  h.views.registerMount(add.id, element(next))
  h.engine.run([add])
  h.views.unregisterMount(add.id, element(old))
  h.clock.tick()
  expect(old.parentElement).toBeNull()
  expect(stale.parentElement).toBeNull()
  expect(h.frameOf(add.id).contains(next)).toBe(true)
  h.abort.abort()
  expect(next.parentElement).toBeNull()
})

test('a frame subscriber can retire the output and draw its replacement immediately', () => {
  const h = createViews()
  h.abort.abort()
  const { frame } = h.engine
  const first = new AbortController()
  const next = new AbortController()
  const attach = (owner: AbortController) =>
    h.views.attachOutput(MAIN_OUTPUT, element(h.root), owner.signal)
  frame.subscribe(() => {
    first.abort()
    present(h, attach(next))
  }, first.signal)
  present(h, attach(first))
  h.layoutApplied = 0
  const { mount } = h.mount(addTerminal('app'))
  expect(h.root.children).toHaveLength(1)
  expect(h.frameOf('app').contains(mount)).toBe(true)
  expect(h.layoutApplied).toBe(1)
  next.abort()
  expect(mount.parentElement).toBeNull()
})

test('a follow-up opens the picker and its focus flush can dispose it', () => {
  const h = phone('one')
  const flush = h.onEffect
  h.onEffect = (effect) => {
    if (effect === 'closeRequested') h.engine.run([{ kind: Cmd.OpenLayer, layer: OVERVIEW_LAYER }])
    flush?.(effect)
  }
  h.engine.frame.subscribe((frame) => {
    if (frame.layers.includes(OVERVIEW_LAYER)) h.presentation.abort()
  }, h.presentation.signal)
  h.engine.run([{ kind: Cmd.Close, id: 'one' }])
  expect(h.engine.layers).toEqual([])
  expect(h.engine.focusedId).toBe('one')
  expect(h.footer.covered).toBe(false)
  expect(h.clock.pending).toBe(0)
  present(h)
  expectApp(h, 'one')
  h.abort.abort()
})

test('interrupt the arriving window, restore the footer and keep the same clients', () => {
  const h = animatedOverview('one', 'two')
  const layer = h.root.children[0]!
  const handle = find(h, 'wos-home-handle')
  const { mount } = h.mount(addTerminal('three'))
  const parent = mount.parentElement
  step(h)
  expect(h.footer.covered).toBe(true)
  expect(h.clock.pending).toBeGreaterThan(0)
  h.presentation.abort()
  expect(h.clock.tick()).toBe(0)
  expect(h.footer.covered).toBe(false)
  expect(handle.parentElement).toBeNull()
  expect(layer.inert).toBe(true)
  expect(mount.parentElement).toBe(parent)
  present(h)
  expect(mount.parentElement).toBe(parent)
  expect(layer.inert).toBe(false)
  expectApp(h, 'three')
  h.abort.abort()
})

test('abort cancels motion, returns exiting mounts and ignores queued completions', () => {
  const h = createViews()
  h.doc.defaultView.prefersReducedMotion = false
  const { mount } = h.mount(addTerminal('one'))
  const frame = h.frameOf('one')
  const rise = frame.animations[0]!
  const fade = frame.animations[1]!
  const settled = fade.onfinish!
  h.engine.run([{ kind: Cmd.RemoveWindow, id: 'one' }])
  h.engine.frame.flush()
  const exit = frame.animations.at(-1)!
  const finished = exit.onfinish!
  h.abort.abort()
  expect([rise.playState, fade.playState, exit.playState]).toEqual(['idle', 'idle', 'idle'])
  expect(mount.parentElement).toBeNull()
  const lifetime = new AbortController()
  const output = h.views.attachOutput(MAIN_OUTPUT, element(h.root), lifetime.signal)
  present(h, output)
  h.engine.run([addTerminal('one')])
  const applied = h.layoutApplied
  settled()
  finished()
  expect(h.frameOf('one').contains(mount)).toBe(true)
  expect(h.layoutApplied).toBe(applied)
  lifetime.abort()
})

test('abort releases the title drag and ignores work already collected by the clock', () => {
  const h = createViews()
  h.mount(addTerminal('one'))
  const frame = h.frameOf('one')
  const before = h.engine.frame.get()
  h.clock.requestFrame(() => h.presentation.abort())
  h.part('one', 'wos-win-bar').dispatchEvent(new FakeEvent('pointerdown', { button: 0 }))
  h.doc.body.dispatchEvent(new FakeEvent('pointermove', { buttons: 1, clientX: 40 }))
  expect(frame.pointerCaptures).toEqual([1])
  expect(h.held).toBe('one')
  h.clock.tick()
  expect(h.held).toBeNull()
  expect(frame.pointerCaptures).toEqual([])
  expect(h.clock.pending).toBe(0)
  expect(frame.style.transform).toBe('')
  present(h)
  h.doc.body.dispatchEvent(new FakeEvent('pointerup', { button: 0, clientX: 70 }))
  expect(h.engine.frame.get()).toBe(before)
  h.abort.abort()
})

test('a detached output follows placement without starting more motion', () => {
  const h = createViews()
  h.doc.defaultView.prefersReducedMotion = false
  h.mount(addTerminal('one'))
  const frame = h.frameOf('one')
  const toggle = { kind: Cmd.ToggleState, id: 'one', state: WindowStateKey.Maximized }
  h.engine.run([toggle])
  h.engine.frame.flush()
  const slide = frame.animations.at(-1)!
  expect(slide.playState).toBe('running')
  h.presentation.abort()
  expect(slide.playState).toBe('idle')
  const count = frame.animations.length
  h.engine.run([toggle])
  h.engine.frame.flush()
  const { x, y } = h.engine.frame.get().windows.get('one')!.rect
  expect(frame.style.translate).toBe(`${x}px ${y}px`)
  expect(frame.animations).toHaveLength(count)
  present(h)
  expect(h.frameOf('one')).toBe(frame)
  h.abort.abort()
})

test('desktop detach also removes card pictures from the previous phone layout', () => {
  const h = animatedOverview('one')
  const frame = h.frameOf('one')
  const picture = find(h, 'wos-card-under')
  expect(frame.contains(picture)).toBe(true)
  h.engine.run([{ kind: Cmd.SetViewport, output: MAIN_OUTPUT, viewport: DEFAULT_VIEWPORT }])
  h.engine.frame.flush()
  h.presentation.abort()
  expect(frame.contains(picture)).toBe(false)
  h.layoutApplied = 0
  present(h)
  expect(h.layoutApplied).toBe(1)
  h.abort.abort()
})

test('retire a held card without reordering it or leaving capture on the old picker', () => {
  const h = animatedOverview('one', 'two')
  const glass = find(h, 'wos-overview')
  pickUp(h, 'two')
  expect(glass.pointerCaptures).toHaveLength(1)
  h.presentation.abort()
  expect(glass.pointerCaptures).toEqual([])
  expect(h.clock.pending).toBe(0)
  expect(h.doc.defaultView.pendingTimers).toBe(0)
  expect(h.engine.windowIds).toEqual(['one', 'two'])
  present(h)
  expectApp(h, 'two')
  h.abort.abort()
})

test('the old exit can finish after the same client node has joined a new frame', () => {
  const h = createViews()
  h.doc.defaultView.prefersReducedMotion = false
  const add = addTerminal('one')
  const { mount } = h.mount(add)
  const old = h.frameOf(add.id)
  h.engine.run([{ kind: Cmd.RemoveWindow, id: add.id }])
  h.views.unregisterMount(add.id, element(mount))
  h.engine.frame.flush()
  const exit = old.animations.at(-1)!
  expect(exit.playState).toBe('running')
  h.views.registerMount(add.id, element(mount))
  h.engine.run([add])
  const frame = h.frameOf(add.id)
  expect(frame).not.toBe(old)
  exit.finish()
  expect(old.parentElement).toBeNull()
  expect(frame.contains(mount)).toBe(true)
  h.abort.abort()
})

test('the shortcut uses its document’s output and respects availability across attachments', () => {
  const h = createViews()
  const requests: string[] = []
  h.openTerminal = (id) => requests.push(id)
  h.views.setNewTerminalAvailable(false)
  const doc = new FakeDocument()
  const id = 'secondary'
  h.engine.run([{ kind: Cmd.AttachOutput, id, viewport: DEFAULT_VIEWPORT }])
  const output = h.views.attachOutput(id, element(doc.body), h.abort.signal)
  output.present({ ...defaultWindowParts, pageKeys: true, footer: fakeFooter(h) }, h.abort.signal)
  newTerminal({ doc })
  newTerminal(h)
  expect(requests).toEqual([])
  h.views.setNewTerminalAvailable(true)
  newTerminal({ doc })
  newTerminal(h)
  expect(requests).toEqual([id, MAIN_OUTPUT])
  h.abort.abort()
})
