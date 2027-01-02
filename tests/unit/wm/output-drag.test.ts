import { expect, test } from 'bun:test'
import {
  afterWindowExit,
  DEFAULT_VIEWPORT,
  KeyForwardResult,
  LayerKind,
  LayoutMode,
  MAIN_OUTPUT,
  WmCommandKind as Cmd,
  type OutputDrop,
  type OutputViewport,
  type LayoutModeValue,
} from '../../../src/wm'
import { defaultWindowParts } from '../../../src/wm/defaults'
import { FakeDocument, FakeEvent, type FakeElement } from './fake-dom'
import {
  addTerminal,
  addWayland,
  createViews,
  expectDeferredScroll,
  fakeFooter,
  ManualClock,
  placeAt,
  rectOf,
  type ViewHarness,
} from './harness'

const SIDE = 'left'
const ID = 'one'
const element = (node: FakeElement) => node as unknown as HTMLElement
const axis = (screenAtAnchor: number, scale: number) => ({
  anchor: 0,
  screenAtAnchor,
  scale,
  scaleError: 0.001,
  offsetError: 0.2,
})

function sample(origin: number, scale: number): OutputViewport {
  return {
    lifetime: new AbortController().signal,
    revision: 1,
    visual: { left: 0, top: 0, width: 1500, height: 900 },
    placement: { kind: 'measured', x: axis(origin, scale), y: axis(0, scale) },
  }
}

const shifts = new WeakMap<FakeDocument, () => void>()
function observe(doc: FakeDocument) {
  class Position {
    constructor(readonly changed: () => void) {}
    observe() {
      shifts.set(doc, this.changed)
    }
    disconnect() {
      shifts.delete(doc)
    }
  }
  class Size {
    observe() {}
    disconnect() {}
  }
  Object.assign(doc.defaultView, {
    innerWidth: 1500,
    innerHeight: 900,
    IntersectionObserver: Position,
    ResizeObserver: Size,
  })
}

function stage(doc: FakeDocument, left: number, top: number) {
  const layer = doc.body.findFirst((el) => el.classList.contains('wos-wm'))!
  let count = 0
  layer.getBoundingClientRect = () => {
    count++
    return { left, top, width: DEFAULT_VIEWPORT.width, height: DEFAULT_VIEWPORT.height }
  }
  return () => count
}

function attach(h: ViewHarness, id: string) {
  const doc = new FakeDocument()
  const clock = new ManualClock()
  Object.assign(doc.defaultView, {
    requestAnimationFrame: clock.requestFrame.bind(clock),
    cancelAnimationFrame: clock.cancelFrame.bind(clock),
  })
  const owner = new AbortController()
  h.abort.signal.addEventListener('abort', () => owner.abort())
  h.engine.run([{ kind: Cmd.AttachOutput, id, viewport: { ...DEFAULT_VIEWPORT, scale: 2 } }])
  const output = h.views.attachOutput(id, element(doc.body), owner.signal)
  output.present({ ...defaultWindowParts, footer: fakeFooter(h), pageKeys: true }, owner.signal)
  observe(doc)
  const reads = stage(doc, 20, 40)
  const preview = () => doc.body.findFirst((el) => el.classList.contains('wos-wm-transfer'))
  return { doc, clock, owner, reads, preview, output }
}

function desktop(layout: LayoutModeValue = LayoutMode.Floating) {
  const drops: OutputDrop[] = []
  const samples = new Map([
    [MAIN_OUTPUT, sample(0, 1)],
    [SIDE, sample(-1000, 1.25)],
  ])
  const enabled = { value: true }
  const h = createViews({
    layout,
    readViewport: (id) => samples.get(id),
    canTransfer: () => enabled.value,
    onOutputDrop: (drop) => drops.push(drop),
  })
  const side = attach(h, SIDE)
  observe(h.doc)
  const reads = stage(h.doc, 10, 30)
  const { mount } = h.mount(addTerminal(ID, { title: 'Shell' }))
  const initial = rectOf(h, ID)!
  const send = (type: string, x: number, y: number, buttons: number, screenX = x) => {
    const event = new FakeEvent(type, { pointerType: 'mouse', clientX: x, clientY: y, buttons })
    const target =
      type === 'pointerdown' ? h.part(ID, 'wos-win-bar') : (h.frameOf(ID) ?? h.doc.body)
    target.dispatchEvent(Object.assign(event, { screenX, screenY: y }))
  }
  const move = (x = -500, y = 300) => send('pointermove', x, y, 1)
  const up = (x = -400, y = 350, screenX = x) => send('pointerup', x, y, 0, screenX)
  const start = () => {
    send('pointerdown', initial.x + 50, initial.y + 42, 1)
    move()
    side.clock.tick()
  }
  return {
    h,
    side,
    samples,
    drops,
    enabled,
    reads,
    initial,
    mount: element(mount),
    send,
    start,
    move,
    up,
  }
}

test('negative origin, zoom and stage insets preserve CSS grip through the actual release and forced refresh', () => {
  const { h, side, drops, enabled, reads, initial, mount, start, move, up } = desktop()
  start()
  const hint = side.preview()!
  expect(hint.inert).toBe(true)
  expect(hint.textContent).toBe('Shell')
  expect(hint.style.translate).toBe('340px 188px')
  expect(hint.style.width).toBe(`${initial.width}px`)
  expect(side.doc.activeElement).toBeNull()
  expect(mount.ownerDocument).toBe(h.doc as unknown as Document)
  const before = [reads(), side.reads()]
  for (const x of [-490, -480, -470]) {
    move(x)
    side.clock.tick()
  }
  expect([reads(), side.reads()]).toEqual(before)
  expect(h.engine.get(ID)?.output).toBe(MAIN_OUTPUT)
  expect(rectOf(h, ID)).toEqual(initial)
  expect(h.log.reports).toHaveLength(0)
  up()
  expect(side.preview()).toBeNull()
  expect(side.clock.pending).toBe(0)
  expect(h.frameOf(ID).pointerCaptures).toEqual([])
  expect(drops).toHaveLength(1)
  const drop = drops[0]!
  expect(drop.mount).toBe(mount)
  expect(drop.source).toBe(MAIN_OUTPUT)
  expect(drop.destination).toBe(SIDE)
  expect(drop.corner).toEqual({ x: 420, y: 228 })
  enabled.value = false
  expect(drop.valid()).toBe(true)
  expect(h.views.unregisterMount(ID, mount)).toBe(true)
  expect(drop.valid()).toBe(false)
  h.engine.run([{ kind: Cmd.MoveToOutput, windowId: ID, output: SIDE }, placeAt(ID, 420, 228)])
  h.engine.frame.flush()
  const winner = element(side.doc.createElement('div'))
  h.views.registerMount(ID, winner)
  expect(h.views.unregisterMount(ID, mount)).toBe(false)
  expect(h.views.refreshMount(ID, mount)).toBe(false)
  expect(h.views.refreshMount(ID, winner)).toBe(true)
  expect(winner.isConnected).toBe(true)
  expect(rectOf(h, ID)).toEqual({ ...initial, x: 420, y: 228 })
  expect(h.views.unregisterMount(ID, winner)).toBe(true)
  const replacement = element(side.doc.createElement('div'))
  h.views.registerMount(ID, replacement)
  expect(h.views.refreshMount(ID, replacement)).toBe(true)
  expect(winner.isConnected).toBe(false)
  expect(replacement.isConnected).toBe(true)
  h.abort.abort()
})

for (const layout of [LayoutMode.Tiling, LayoutMode.Scrolling]) {
  test(`a ${layout} destination names its policy and receives no floating corner`, () => {
    const { h, side, drops, start, up } = desktop()
    h.engine.run([{ kind: Cmd.SetLayout, output: SIDE, layout }])
    start()
    expect(side.preview()?.textContent.toLowerCase()).toContain(layout)
    up()
    expect(drops[0]?.corner).toBeNull()
    expect(h.log.reports).toHaveLength(0)
    h.abort.abort()
  })

  test(`leaving ${layout} previews the receiving floating size and title clamp`, () => {
    const { h, side, drops, start, move, up } = desktop(layout)
    start()
    move(-500, 55)
    side.clock.tick()
    const hint = side.preview()!
    expect(hint.style.translate).toBe('340px 0px')
    up(-500, 55)
    const { x, y } = drops[0]!.corner!
    h.engine.run([{ kind: Cmd.MoveToOutput, windowId: ID, output: SIDE }, placeAt(ID, x, y)])
    const rect = rectOf(h, ID)!
    expect(hint.style.width).toBe(`${rect.width}px`)
    expect(hint.style.height).toBe(`${rect.height}px`)
    expect({ x: rect.x, y: rect.y }).toEqual({ x, y })
    h.abort.abort()
  })
}

test('local reentry wins over overlap, without a foreign drop', () => {
  const { h, side, start, up, drops, initial } = desktop()
  start()
  expect(side.preview()).not.toBeNull()
  up(300, 300)
  expect(drops).toHaveLength(0)
  expect(rectOf(h, ID)).toEqual({ ...initial, x: 250, y: 258 })
  expect(side.preview()).toBeNull()
  h.abort.abort()
})

const cancel: Record<string, (d: ReturnType<typeof desktop>) => void> = {
  gap: ({ up }) => up(-1200),
  edge: ({ up }) => up(-975),
  contradiction: ({ up }) => up(-400, 350, -200),
  blur: ({ h }) => h.doc.defaultView.dispatchEvent(new FakeEvent('blur')),
  Escape: ({ h }) =>
    h.doc.body.dispatchEvent(new FakeEvent('keydown', { key: 'Escape', code: 'Escape' })),
  pointercancel: ({ send }) => send('pointercancel', -500, 300, 0),
  buttonless: ({ send, h }) => {
    send('pointermove', -500, 300, 0)
    expect(h.frameOf(ID).pointerCaptures).toHaveLength(0)
  },
  missed: ({ send, h }) => {
    send('lostpointercapture', -500, 300, 0)
    h.clock.tick()
    h.clock.tick()
  },
  retired: ({ side }) => side.owner.abort(),
  replaced: ({ h, mount }) => {
    h.views.unregisterMount(ID, mount)
    h.views.registerMount(ID, mount)
    h.views.refreshMount(ID, mount)
  },
  shifted: ({ side }) => stage(side.doc, 25, 40),
  moved: ({ side, samples }) => {
    samples.set(SIDE, { ...samples.get(SIDE)!, revision: 2 })
    side.clock.tick()
    expect(side.preview()).toBeNull()
  },
  staleSource: ({ samples }) => samples.set(MAIN_OUTPUT, sample(0, 1)),
  busy: ({ enabled }) => {
    enabled.value = false
  },
}
for (const [name, interrupt] of Object.entries(cancel)) {
  test(`${name} cannot convert a previous preview into a foreign or local drop`, () => {
    const d = desktop()
    d.start()
    expect(d.side.preview()).not.toBeNull()
    interrupt(d)
    d.up()
    expect(d.side.preview()).toBeNull()
    expect(d.drops).toHaveLength(0)
    expect(rectOf(d.h, ID)).toEqual(d.initial)
    expect(d.h.log.reports).toHaveLength(0)
    d.h.abort.abort()
  })
}

test('the matching up during lost-capture grace can still decide a foreign drop', () => {
  const { h, drops, start, send, up } = desktop()
  start()
  send('lostpointercapture', -500, 300, 0)
  send('pointermove', -510, 300, 0)
  // A first frame tick (same BeginMainFrame as rAF-aligned input) must not cancel the drop.
  h.clock.tick()
  up()
  h.clock.tick()
  expect(drops).toHaveLength(1)
  expect(drops[0]?.corner).toEqual({ x: 420, y: 228 })
  h.abort.abort()
})

for (const competitor of ['unknown', 'overlapping', 'uncertain']) {
  test(`${competitor} coordinates prevent crossing`, () => {
    const { h, side, samples, drops, start, up } = desktop()
    if (competitor === 'uncertain') {
      const x = { ...axis(-1000, 1.25), offsetError: 15 }
      samples.set(SIDE, {
        ...samples.get(SIDE)!,
        placement: { kind: 'measured', x, y: axis(0, 1.25) },
      })
    } else {
      attach(h, 'third')
      if (competitor === 'overlapping') samples.set('third', sample(-900, 1.5))
    }
    start()
    expect(side.preview()).toBeNull()
    up()
    expect(drops).toHaveLength(0)
    expect(h.log.reports).toHaveLength(0)
    h.abort.abort()
  })
}

test('a secondary routes local layouts without dispatching to the main layer, selection or Wayland keyboard', () => {
  const { h, side } = desktop()
  h.mount(addWayland('wl', { width: 320, height: 240 }))
  const guest: string[] = []
  h.client = {
    acceptsInput: () => true,
    ownsImeField: () => false,
    keyDown: () => {
      guest.push('down')
      return KeyForwardResult.Consumed
    },
    keyUp: () => {
      guest.push('up')
      return true
    },
    blur: () => guest.push('blur'),
  }
  h.engine.run([
    {
      kind: Cmd.OpenLayer,
      layer: {
        id: 'menu',
        kind: LayerKind.Launcher,
        parentId: null,
        connectionGen: null,
        holdsFocus: false,
        dismissOnEscape: true,
        dismissOnOutside: true,
      },
    },
  ])
  const key = (doc: FakeDocument, code: string) => {
    const init = { code, key: code.replace('Key', ''), altKey: true, shiftKey: true }
    doc.body.dispatchEvent(new FakeEvent('keydown', init))
    doc.body.dispatchEvent(new FakeEvent('keyup', init))
  }
  side.doc.body.dispatchEvent(new FakeEvent('pointerdown'))
  side.doc.body.dispatchEvent(new FakeEvent('keydown', { key: 'Escape', code: 'Escape' }))
  for (const code of ['KeyQ', 'KeyO', 'KeyF', 'KeyM', 'KeyH', 'KeyA', 'Space']) key(side.doc, code)
  h.doc.focused = false
  key(h.doc, 'KeyQ')
  side.doc.defaultView.dispatchEvent(new FakeEvent('blur'))
  side.owner.abort()
  expect(h.engine.layoutOf(SIDE)).toBe(LayoutMode.Scrolling)
  expect(h.engine.layoutOf(MAIN_OUTPUT)).toBe(LayoutMode.Floating)
  expect(h.engine.focusedId).toBe('wl')
  expect(h.engine.get('wl')?.requested.maximized).toBe(false)
  expect(h.engine.get('wl')?.requested.fullscreen).toBe(false)
  expect(h.engine.layers).toHaveLength(1)
  expect(h.log.closes).toHaveLength(0)
  expect(guest).toEqual([])
  h.abort.abort()
})

test('a released drag cannot authorize an identically re-registered source or a moved receiver', () => {
  const { h, start, up, samples, drops, mount } = desktop()
  start()
  up()
  const first = drops[0]!
  expect(first.valid()).toBe(true)
  samples.set(SIDE, { ...samples.get(SIDE)!, revision: 2 })
  expect(first.valid()).toBe(false)
  start()
  up()
  const second = drops[1]!
  expect(second.valid()).toBe(true)
  h.views.unregisterMount(ID, mount)
  h.views.registerMount(ID, mount)
  expect(h.views.refreshMount(ID, mount)).toBe(true)
  expect(second.valid()).toBe(false)
  h.abort.abort()
})

test('unmeasured output leaves local placement intact, including a reentry before any preview frame', () => {
  const { h, side, samples, start, up, initial, drops } = desktop()
  samples.set(SIDE, { ...samples.get(SIDE)!, placement: { kind: 'uncertain' } })
  start()
  expect(side.clock.pending).toBe(0)
  up(400, 350)
  expect(rectOf(h, ID)).toEqual({ ...initial, x: 350, y: 308 })
  expect(drops).toHaveLength(0)
  h.abort.abort()
})

for (const { name, miss } of [
  {
    name: 'buttonless re-entry',
    miss: (d: ReturnType<typeof desktop>, startX: number, startY: number) =>
      d.send('pointermove', startX, startY, 0),
  },
  {
    name: 'lost-capture timeout',
    miss: (d: ReturnType<typeof desktop>, startX: number, startY: number) => {
      d.send('lostpointercapture', DEFAULT_VIEWPORT.width - 2, startY, 0)
      d.send('pointermove', startX, startY, 0)
      d.h.clock.tick()
      d.h.clock.tick()
    },
  },
]) {
  test(`uncalibrated multi-desktop drag puts the window back on ${name} after moving near the edge`, () => {
    const d = desktop()
    const { h, side, samples, send, move, initial, drops } = d
    samples.set(MAIN_OUTPUT, { ...samples.get(MAIN_OUTPUT)!, placement: { kind: 'uncertain' } })
    samples.set(SIDE, { ...samples.get(SIDE)!, placement: { kind: 'uncertain' } })
    const startX = initial.x + 50
    const startY = initial.y + 42
    send('pointerdown', startX, startY, 1)
    move(startX + 20, startY)
    // Last in-viewport move before leaving the viewport (Firefox may drop outside moves and up).
    move(DEFAULT_VIEWPORT.width - 2, startY)
    h.clock.tick()
    expect(h.held).toBe(ID)
    miss(d, startX, startY)
    expect(h.held).toBeNull()
    expect(h.frameOf(ID).pointerCaptures).toEqual([])
    expect(side.preview()).toBeNull()
    expect(drops).toHaveLength(0)
    expect(h.log.reports).toEqual([])
    expect(rectOf(h, ID)).toEqual(initial)
    h.abort.abort()
  })
}

test('a local floating drop with rAF-aligned capture loss still settles at the release position with a second desktop open', () => {
  const { h, side, samples, send, move, up, initial, drops } = desktop()
  samples.set(MAIN_OUTPUT, { ...samples.get(MAIN_OUTPUT)!, placement: { kind: 'uncertain' } })
  samples.set(SIDE, { ...samples.get(SIDE)!, placement: { kind: 'uncertain' } })
  send('pointerdown', initial.x + 50, initial.y + 42, 1)
  move(400, 350)
  h.clock.tick()
  send('lostpointercapture', 404, 352, 0)
  send('pointermove', 406, 354, 0)
  h.clock.tick()
  expect(h.held).toBe(ID)
  up(412, 360)
  expect(h.held).toBeNull()
  expect(side.preview()).toBeNull()
  expect(drops).toHaveLength(0)
  expect(h.log.reports).toHaveLength(1)
  expect(rectOf(h, ID)).toEqual({ ...initial, x: 362, y: 318 })
  h.abort.abort()
})

test('released before the destination paints, the release alone decides and no late hint appears', () => {
  const { h, side, send, initial, move, up, drops } = desktop()
  send('pointerdown', initial.x + 50, initial.y + 42, 1)
  move()
  expect(side.clock.pending).toBe(1)
  up()
  expect(drops[0]?.corner).toEqual({ x: 420, y: 228 })
  expect(side.clock.tick()).toBe(0)
  expect(side.preview()).toBeNull()
  h.abort.abort()
})

test('a visible viewport can clip an otherwise unambiguous crossing', () => {
  const { h, side, samples, start, up, drops } = desktop()
  samples.set(SIDE, {
    ...samples.get(SIDE)!,
    visual: { left: 500, top: 0, width: 700, height: 500 },
  })
  start()
  up()
  expect(side.preview()).toBeNull()
  expect(drops).toHaveLength(0)
  h.abort.abort()
})

test('rapid returns remove the old frame and mount before any fade can show an empty client', () => {
  const { h, side, mount } = desktop()
  h.doc.defaultView.prefersReducedMotion = false
  side.doc.defaultView.prefersReducedMotion = false
  let current = mount
  for (const output of [SIDE, MAIN_OUTPUT, SIDE]) {
    const source = current.ownerDocument
    const outgoing = current.parentElement!.parentElement!
    const target = output === SIDE ? side.doc : h.doc
    expect(h.views.unregisterMount(ID, current)).toBe(true)
    h.engine.run([{ kind: Cmd.MoveToOutput, windowId: ID, output }])
    h.engine.frame.flush()
    expect(current.isConnected).toBe(false)
    expect(outgoing.isConnected).toBe(false)
    expect(source.body.contains(outgoing)).toBe(false)
    current = element(target.createElement('div'))
    h.views.registerMount(ID, current)
    expect(h.views.refreshMount(ID, current)).toBe(true)
  }
  h.abort.abort()
})

function pressAgain(target: FakeElement, x: number, y: number) {
  target.dispatchEvent(
    new FakeEvent('pointerdown', {
      pointerType: 'mouse',
      buttons: 1,
      button: 0,
      clientX: x,
      clientY: y,
    }),
  )
}

test('a fresh background click cannot release a drag that lost capture with buttons down', () => {
  const { h, side, start, send, initial, drops } = desktop()
  start()
  send('lostpointercapture', -500, 300, 1)
  pressAgain(h.doc.body, 70, 100)
  h.doc.body.dispatchEvent(
    new FakeEvent('pointerup', { pointerType: 'mouse', clientX: 70, clientY: 100 }),
  )
  expect(rectOf(h, ID)).toEqual(initial)
  expect(h.log.reports).toHaveLength(0)
  expect(drops).toHaveLength(0)
  expect(h.held).toBeNull()
  expect(side.preview()).toBeNull()
  expect(side.clock.pending).toBe(0)
  h.abort.abort()
})

test('a second title gets its own pickup after the first release was missed', () => {
  const { h, side, start, send, move, up, initial, drops } = desktop()
  h.mount(addTerminal('two', { focus: false }))
  const next = rectOf(h, 'two')!
  start()
  send('lostpointercapture', -500, 300, 1)
  pressAgain(h.part('two', 'wos-win-bar'), next.x + 60, next.y + 40)
  move(730, 320)
  expect(h.held).toBe('two')
  expect(side.preview()).toBeNull()
  up(740, 330)
  expect(rectOf(h, 'two')).toEqual({ ...next, x: 680, y: 290 })
  expect(rectOf(h, ID)).toEqual(initial)
  expect(h.log.reports).toHaveLength(1)
  expect(drops).toHaveLength(0)
  h.abort.abort()
})

test('a captured move with button zero but no buttons cancels and releases capture', () => {
  const { h, side, start, initial, drops, up } = desktop()
  start()
  const frame = h.frameOf(ID)
  expect(frame.pointerCaptures).toEqual([1])
  const move = new FakeEvent('pointermove', {
    pointerType: 'mouse',
    button: 0,
    buttons: 0,
    clientX: -400,
    clientY: 350,
  })
  frame.dispatchEvent(Object.assign(move, { screenX: -400, screenY: 350 }))
  expect(frame.pointerCaptures).toEqual([])
  expect(h.held).toBeNull()
  expect(side.preview()).toBeNull()
  up()
  expect(drops).toHaveLength(0)
  expect(h.log.reports).toHaveLength(0)
  expect(rectOf(h, ID)).toEqual(initial)
  h.abort.abort()
})

test('a source stage shifted under a captured drag cannot claim a gap as local', () => {
  const { h, side, start, up, initial, drops } = desktop()
  start()
  stage(h.doc, 10, 130)
  up(700, 100)
  expect(rectOf(h, ID)).toEqual(initial)
  expect(h.log.reports).toHaveLength(0)
  expect(drops).toHaveLength(0)
  expect(side.preview()).toBeNull()
  h.abort.abort()
})

for (const source of [false, true]) {
  test(`a shifted ${source ? 'source' : 'receiver'} clears the hint before release`, () => {
    const { h, side, start, up, initial, drops } = desktop()
    start()
    expect(side.preview()).not.toBeNull()
    const doc = source ? h.doc : side.doc
    stage(doc, 25, 40)
    shifts.get(doc)?.()
    side.clock.tick()
    expect(side.preview()).toBeNull()
    expect(shifts.has(h.doc)).toBe(false)
    expect(shifts.has(side.doc)).toBe(false)
    expect(side.clock.pending).toBe(0)
    up()
    expect(rectOf(h, ID)).toEqual(initial)
    expect(drops).toHaveLength(0)
    h.abort.abort()
  })
}

function occupied() {
  const { h, side, mount } = desktop()
  const local = h.doc.createElement('textarea')
  mount.append(element(local))
  const remote = side.doc.createElement('textarea')
  h.views.registerMount('two', element(remote))
  h.engine.run([addTerminal('two', { output: SIDE })])
  h.engine.frame.flush()
  remote.focus()
  local.focus()
  return { h, side, local, remote, mount }
}

function trustedKey(
  target: FakeElement,
  init: ConstructorParameters<typeof FakeEvent>[1] = {},
  type = 'keydown',
) {
  const key = new FakeEvent(type, { key: 'a', code: 'KeyA', ...init })
  target.dispatchEvent(Object.assign(key, { isTrusted: true }))
}

test('the first key reaches the active terminal with its output selected and the first shortcut acts there', () => {
  const { h, local, remote } = occupied()
  expect(h.engine.focusedId).toBe('two')
  const seen: (string | null)[] = []
  local.addEventListener('keydown', () => seen.push(h.engine.focusedId))
  trustedKey(local)
  expect(seen).toEqual([ID])
  expect(h.engine.focusedId).toBe(ID)
  trustedKey(remote, { key: 'Q', code: 'KeyQ', altKey: true, shiftKey: true })
  expect(h.engine.focusedId).toBe('two')
  expect(h.log.closes).toEqual(['two'])
  h.abort.abort()
})

test('a host editor, stale keys, composition and a retired mount cannot select an output', () => {
  const { h, local, mount } = occupied()
  const editor = h.doc.createElement('input')
  h.root.append(editor)
  editor.focus()
  trustedKey(editor)
  trustedKey(local)
  local.focus()
  local.dispatchEvent(new FakeEvent('keydown', { key: 'a', code: 'KeyA' }))
  trustedKey(local, {}, 'keyup')
  trustedKey(local, { repeat: true })
  trustedKey(local, { isComposing: true })
  trustedKey(local, { key: 'Process' })
  trustedKey(local, { keyCode: 229 })
  h.doc.focused = false
  trustedKey(local)
  h.doc.focused = true
  expect(h.engine.focusedId).toBe('two')
  h.views.unregisterMount(ID, mount)
  h.views.registerMount(ID, mount)
  trustedKey(local)
  expect(h.engine.focusedId).toBe('two')
  h.abort.abort()
})

test('a covered terminal or a focus-holding layer cannot be displaced by an old active element', () => {
  const { h, local } = occupied()
  h.mount(addTerminal('three'))
  h.engine.run([{ kind: Cmd.Focus, id: 'two' }])
  local.focus()
  trustedKey(local)
  expect(h.engine.focusedId).toBe('two')
  const layer = {
    id: 'menu',
    kind: LayerKind.Launcher,
    parentId: null,
    connectionGen: null,
    holdsFocus: true,
    dismissOnEscape: true,
    dismissOnOutside: true,
  }
  h.engine.run([
    { kind: Cmd.RemoveWindow, id: 'three' },
    { kind: Cmd.OpenLayer, layer },
  ])
  h.engine.frame.flush()
  trustedKey(local)
  expect(h.engine.focusedId).toBeNull()
  h.engine.run([{ kind: Cmd.LayerEscape }])
  expect(h.engine.focusedId).toBe('two')
  h.abort.abort()
})

test('retiring a secondary document releases a closing client exactly once', () => {
  const { h, side, remote } = occupied()
  const frame = remote.parentElement!.parentElement!
  side.doc.defaultView.prefersReducedMotion = false
  h.engine.run([{ kind: Cmd.RemoveWindow, id: 'two' }])
  h.engine.frame.flush()
  const late = frame.animations.at(-1)!.onfinish!
  let releases = 0
  afterWindowExit(element(remote), () => releases++)
  expect(releases).toBe(0)
  side.output.retireDocument()
  expect(releases).toBe(1)
  late()
  side.owner.abort()
  h.abort.abort()
  expect(releases).toBe(1)
})

test('retiring a disappearing document leaves the active terminal alone and releases every binding', () => {
  const { h, side, remote } = occupied()
  const layer = side.doc.body.findFirst((el) => el.classList.contains('wos-wm'))!
  const frame = remote.parentElement!.parentElement!
  const view = side.doc as unknown as Document
  const before = h.layoutApplied
  side.output.retireDocument()
  side.owner.abort()
  expect(h.views.keys(view)).toBeUndefined()
  expect(side.doc.body.listenerCount('keydown')).toBe(0)
  expect(side.doc.body.listenerCount('pointerdown')).toBe(0)
  expect(layer.inert).toBe(false)
  expect(layer.style.visibility).toBe('')
  expect(remote.isConnected).toBe(true)
  expect(side.doc.activeElement === remote).toBe(true)
  expect(frame.contains(remote)).toBe(true)
  expect(h.layoutApplied).toBe(before)
  h.views.unregisterMount('two', element(remote))
  h.engine.run([{ kind: Cmd.DetachOutput, id: SIDE }])
  h.engine.frame.flush()
  expect(remote.isConnected).toBe(true)
  expect(side.doc.activeElement === remote).toBe(true)
  const fresh = attach(h, SIDE)
  side.output.retireDocument()
  expect(h.views.keys(fresh.doc as unknown as Document)).toBeDefined()
  h.abort.abort()
})

test('retirement cancels a held drag and its preview without tearing down the source DOM', () => {
  const { h, side, start, mount } = desktop()
  start()
  expect(side.preview()).not.toBeNull()
  h.output.retireDocument()
  expect(mount.isConnected).toBe(true)
  expect(h.held).toBeNull()
  expect(side.preview()).toBeNull()
  expect(side.clock.pending).toBe(0)
  expect(h.clock.pending).toBe(0)
  h.abort.abort()
})

test('a viewport read that starts a new press keeps its strip still until release', () => {
  let changed = false
  const h = createViews({
    layout: LayoutMode.Scrolling,
    onOutputDrop: () => {
      throw Error('stale drop')
    },
    readViewport: () => {
      if (!changed) {
        changed = true
        h.part('next', 'wos-win-bar').dispatchEvent(
          new FakeEvent('pointerdown', { pointerType: 'mouse', clientX: 800, buttons: 1 }),
        )
      }
      return undefined
    },
  })
  const secondary = attach(h, SIDE)
  observe(h.doc)
  stage(h.doc, 10, 30)
  for (const id of [ID, 'next', 'third', 'fourth']) h.mount(addTerminal(id))
  h.engine.run([{ kind: Cmd.Focus, id: ID }])
  h.engine.frame.flush()
  const layer = h.root.findFirst((el) => el.classList.contains('wos-wm'))!
  expect(layer.scrollLeft).toBe(0)
  h.part(ID, 'wos-win-bar').dispatchEvent(
    new FakeEvent('pointerdown', { pointerType: 'mouse', clientX: 500, buttons: 1 }),
  )
  const move = new FakeEvent('pointermove', { pointerType: 'mouse', clientX: 520, buttons: 1 })
  h.doc.body.dispatchEvent(Object.assign(move, { screenX: 520, screenY: 100 }))
  expect(changed).toBe(true)
  expect(h.engine.focusedId).toBe('next')
  h.clock.tick()
  secondary.clock.tick()
  expect(secondary.preview()).toBeNull()
  expect(h.frameOf(ID).pointerCaptures).toEqual([])
  expect(h.held).toBeNull()
  expectDeferredScroll(h, layer, new FakeEvent('pointerup', { pointerType: 'mouse', clientX: 800 }))
  h.abort.abort()
})
