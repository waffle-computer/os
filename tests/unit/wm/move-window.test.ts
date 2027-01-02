import { expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  MAIN_OUTPUT,
  MoveRefusal,
  WmCommandKind,
  type WmFrame,
} from '../../../src/wm'
import { defaultWindowParts } from '../../../src/wm/defaults'
import { FakeDocument, type FakeElement } from './fake-dom'
import {
  addTerminal,
  addWayland,
  clearLog,
  createViews,
  fakeFooter,
  windowLevel,
  windowTop,
} from './harness'

const SECOND = 'second'
const MARKER = 'marker'
const CONTROL = 'control'
const asHost = (element: FakeElement) => element as unknown as HTMLElement

/** Supply flex layout for both fake stages and count only actual frame insertions. */
function stage(root: FakeElement) {
  const doc = root.ownerDocument
  Object.assign(doc.defaultView, { document: doc })
  const layer = root.children[0]!
  const insert = layer.insertBefore.bind(layer)
  let count = 0
  layer.getBoundingClientRect = () => ({
    left: 10,
    top: 20,
    width: DEFAULT_VIEWPORT.width,
    height: DEFAULT_VIEWPORT.height,
  })
  layer.insertBefore = (frame, ref) => {
    insert(frame, ref)
    if (!frame.dataset.windowId) return
    count++
    const body = frame.children[1]!
    body.getBoundingClientRect = () => {
      const title = Number.parseInt(frame.style.getPropertyValue('--wos-title-height'))
      const [x, y] = frame.style.translate!.split(' ').map((v) => Number.parseInt(v))
      const origin = layer.getBoundingClientRect()
      return {
        left: origin.left + x!,
        top: origin.top + y! + title,
        width: Number.parseInt(frame.style.width!),
        height: Number.parseInt(frame.style.height!) - title,
      }
    }
  }
  const park = () => {
    const mount = doc.createElement('div')
    mount.hidden = true
    doc.body.append(mount)
    return asHost(mount)
  }
  return { doc, park, inserted: () => count, layer }
}

function pair() {
  const h = createViews()
  const { engine, views } = h
  h.mount(addTerminal('shell'))
  const a = stage(h.root)
  const doc = new FakeDocument()
  const other = doc.createElement('div')
  doc.body.append(other)
  engine.run([{ kind: WmCommandKind.AttachOutput, id: SECOND, viewport: DEFAULT_VIEWPORT }])
  engine.frame.flush()
  const lifetime = new AbortController()
  const output = views.attachOutput(SECOND, asHost(other), lifetime.signal)
  output.present({ ...defaultWindowParts, footer: fakeFooter(h) }, lifetime.signal)
  const b = stage(other)
  const start = (id: string, size: number, focus: boolean) => {
    const mount = a.park()
    const command = addWayland(id, { width: size, height: size }, { focus, restoreKey: id })
    const registration = views.reserveCold(command, mount)!
    mount.hidden = false
    expect(registration.commit()).toBe(true)
    return { mount, registration }
  }
  const control = start(CONTROL, 64, true)
  control.mount.focus()
  const marker = start(MARKER, 60, false)
  clearLog(h.log)
  const frames: WmFrame[] = []
  engine.frame.subscribe((frame) => frames.push(frame), h.abort.signal)
  const stop = () => {
    lifetime.abort()
    h.abort.abort()
  }
  return { h, a, b, control, marker, frames, engine, views, stop, lifetime }
}

for (const refusal of Object.values(MoveRefusal)) {
  test(`reject after ${refusal} without touching either output or configure history`, () => {
    const { h, b, marker, frames, engine, views, control, stop } = pair()
    const initial = engine.frame.get()
    const persisted = engine.serialize()
    const configured = new Map(h.serials)
    const source = marker.mount
    const srcBody = source.parentElement
    const applied = h.layoutApplied
    const target = b.park()
    const parkedAt = target.parentElement
    const place = views.placeOf(MARKER)
    const before = engine.get(MARKER)
    expect(views.reserveMove(MARKER, source, SECOND, target, refusal)).toBeNull()
    expect(b.inserted()).toBe(refusal === MoveRefusal.Placed ? 1 : 0)
    expect(target.parentElement).toBe(parkedAt)
    expect(source.parentElement).toBe(srcBody)
    expect(views.registered(MARKER, source)).toBe(MAIN_OUTPUT)
    expect(views.registered(MARKER, target)).toBeUndefined()
    expect(views.placeOf(MARKER)).toEqual(place)
    expect(control.registration.current()).toBe(true)
    expect(marker.registration.current()).toBe(true)
    expect(engine.get(MARKER)).toBe(before)
    expect(engine.frame.get()).toBe(initial)
    expect(engine.serialize()).toEqual(persisted)
    expect(engine.focusedId).toBe(CONTROL)
    expect(h.serials).toEqual(configured)
    expect(h.layoutApplied).toBe(applied)
    expect(h.clock.pending).toBe(0)
    expect(frames).toEqual([])
    expect(h.log.order).toEqual([])
    engine.run([addWayland('probe', { width: 300, height: 200 }, { focus: false })])
    expect(h.serials.get('probe')! - configured.get(MARKER)!).toBe(1)
    stop()
  })
}

test('two round trips replace only the marker and keep the exact foreground frame', () => {
  const { h, a, b, marker, frames, engine, views, control, stop } = pair()
  const foreground = h.frameOf(CONTROL)
  const before = engine.frame.get()
  const initial = engine.serialize()
  const first = before.windows.get(MARKER)!
  let source = marker.mount
  let previous = marker.registration
  for (const output of [SECOND, MAIN_OUTPUT, SECOND, MAIN_OUTPUT]) {
    const dest = output === SECOND ? b : a
    const target = dest.park()
    const start = engine.frame.get()
    const move = views.reserveMove(MARKER, source, output, target)!
    expect(move.current()).toBe(true)
    expect(previous.current()).toBe(true)
    expect(engine.frame.get()).toBe(start)
    expect(views.mountOf(MARKER)).toBe(source)
    expect(views.registered(MARKER, target)).toBeUndefined()
    target.hidden = false
    expect(move.commit()).toBe(true)
    expect(move.commit()).toBe(false)
    expect(move.current()).toBe(true)
    expect(previous.current()).toBe(false)
    expect(views.registered(MARKER, source)).toBeUndefined()
    expect(views.registered(MARKER, target)).toBe(output)
    expect(source.isConnected).toBe(false)
    expect(views.unregisterMount(MARKER, source)).toBe(false)
    expect(target.isConnected).toBe(true)
    const frame = engine.frame.get()
    expect(frame.persistEpoch).toBe(start.persistEpoch + 1)
    expect(frame.windows.get(MARKER)?.rect).toEqual(first.rect)
    expect(frame.windows.get(CONTROL)).toBe(before.windows.get(CONTROL))
    expect(h.frameOf(CONTROL)).toBe(foreground)
    expect(windowTop(a.layer)).toBe(windowLevel(foreground))
    expect(windowTop(b.layer)).toBe(1)
    expect(control.registration.current()).toBe(true)
    expect(engine.focusedId).toBe(CONTROL)
    expect(a.doc.activeElement).toBe(control.mount as unknown as FakeElement)
    expect(h.log.order).toEqual([])
    source = target
    previous = move
  }
  expect(frames).toHaveLength(4)
  expect(engine.serialize()).toEqual(initial)
  expect(engine.frame.get().outputs).toEqual(before.outputs)
  stop()
})

test('a stale move loses eligibility before cutover and cannot retire the source', () => {
  const { a, b, views, control, marker, frames, lifetime, stop } = pair()
  const target = b.park()
  const reserve = () => views.reserveMove(MARKER, marker.mount, SECOND, target)
  expect(views.reserveMove(CONTROL, control.mount, SECOND, target)).toBeNull()
  expect(views.reserveMove(MARKER, marker.mount, MAIN_OUTPUT, target)).toBeNull()
  expect(views.reserveMove(MARKER, marker.mount, SECOND, a.park())).toBeNull()
  const focus = reserve()!
  b.doc.body.focus()
  expect(focus.current()).toBe(false)
  expect(focus.commit()).toBe(false)
  const stale = reserve()!
  lifetime.abort()
  expect(stale.current()).toBe(false)
  expect(stale.commit()).toBe(false)
  expect(marker.registration.current()).toBe(true)
  expect(views.mountOf(MARKER)).toBe(marker.mount)
  expect(frames).toEqual([])
  stop()
})

test('an expired reservation and a recycled control registration cannot claim the marker', async () => {
  const { b, engine, views, marker, control, frames, stop } = pair()
  const before = engine.frame.get()
  const target = b.park()
  const attempt = () => views.reserveMove(MARKER, marker.mount, SECOND, target)
  const expired = attempt()!
  await Promise.resolve()
  const renewed = attempt()!
  expect(expired.current()).toBe(false)
  expect(expired.commit()).toBe(false)
  expect(renewed.current()).toBe(true)
  renewed.discard()
  expect(views.unregisterMount(CONTROL, control.mount)).toBe(true)
  views.registerMount(CONTROL, control.mount)
  expect(views.refreshMount(CONTROL, control.mount)).toBe(true)
  expect(attempt()).toBeNull()
  expect(marker.registration.current()).toBe(true)
  expect(engine.frame.get()).toBe(before)
  expect(frames).toEqual([])
  stop()
})
