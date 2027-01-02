import { expect, mock, test } from 'bun:test'
import {
  afterWindowExit,
  DestinationKind,
  LayoutMode,
  MAIN_OUTPUT,
  ResizeEdge,
  WindowStateKey,
  WmCommandKind as Cmd,
  type WmCommand,
} from '../../../src/wm'
import type { FakeElement } from './fake-dom'
import { addTerminal, createViews, rectOf, type ViewHarness } from './harness'

const id = 'moving'
const minimize = { kind: Cmd.ToggleState, state: WindowStateKey.Minimized, id }
const close = { kind: Cmd.RemoveWindow, id }
const focus = { kind: Cmd.Focus, id }

function draw(h: ViewHarness, command: WmCommand) {
  h.engine.run([command])
  h.engine.frame.flush()
}

function open(
  layout: typeof LayoutMode.Floating | typeof LayoutMode.Scrolling = LayoutMode.Floating,
) {
  const h = createViews({ layout })
  h.mount(addTerminal('first'))
  const { mount } = h.mount(addTerminal(id))
  h.doc.defaultView.prefersReducedMotion = false
  return { h, frame: h.frameOf(id), mount: mount as unknown as HTMLElement }
}

test('minimize removes input and coverage immediately, close releases once without a second exit', () => {
  const { h, frame, mount } = open()
  draw(h, minimize)
  const departure = frame.animations.at(-1)!
  const late = departure.onfinish!
  expect(frame.hidden).toBe(true)
  expect(frame.inert).toBe(true)
  expect(h.views.isShown(id)).toBe(false)
  expect(h.engine.focusedId).toBe('first')
  draw(h, close)
  const dispose = mock(() => {})
  afterWindowExit(mount, dispose)
  expect(frame.isConnected).toBe(false)
  expect(frame.animations).toHaveLength(1)
  late()
  expect(dispose).toHaveBeenCalledTimes(1)
})

test('a restored window gives resize control of its first frame', () => {
  const { h, frame } = open()
  draw(h, minimize)
  const late = frame.animations.at(-1)!.onfinish!
  draw(h, focus)
  const restore = frame.animations.at(-1)!
  late()
  expect(frame.inert).toBe(false)
  expect(frame.hidden).toBe(false)
  expect(restore.playState).toBe('running')
  draw(h, { kind: Cmd.BeginResize, id, edge: ResizeEdge.BottomRight })
  expect(restore.playState).toBe('idle')
  expect(frame.style.willChange).toBe('translate')
})

test('a window at the origin still zooms in both directions', () => {
  const { h, frame } = open()
  draw(h, { kind: Cmd.Place, id, to: { kind: DestinationKind.Position, x: 0, y: 0 } })
  const original = rectOf(h, id)!
  expect(original).toMatchObject({ x: 0, y: 0 })
  const maximize = { kind: Cmd.ToggleState, id, state: WindowStateKey.Maximized }
  draw(h, maximize)
  expect(frame.animations[0]!.keyframes[0]!.transform).toContain('scale(')
  frame.animations[0]!.finish()
  draw(h, maximize)
  expect(frame.animations[1]!.keyframes[0]!.transform).toContain('scale(')
  expect(rectOf(h, id)).toEqual(original)
})

test('a departing column stays in strip coordinates until a workspace switch parks it', () => {
  const { h, frame } = open(LayoutMode.Scrolling)
  const before = frame.style.translate
  draw(h, minimize)
  draw(h, { kind: Cmd.UpdateWindow, id, title: 'Changed' })
  expect(frame.style.translate).toBe(before)
  expect(frame.inert).toBe(true)
  draw(h, { kind: Cmd.CreateWorkspace, output: MAIN_OUTPUT, workspaceId: 'next' })
  expect(frame.animations.at(-1)!.playState).toBe('idle')
  expect(frame.classList.contains('is-minimizing')).toBe(false)
  expect(frame.hidden).toBe(true)
  const { x, y } = rectOf(h, id)!
  expect(frame.style.translate).toBe(`${x}px ${y}px`)
})

test('locking ends departures before hiding other outputs', () => {
  const { h, frame } = open()
  draw(h, minimize)
  h.views.setExclusiveInput(h.doc.createElement('div') as unknown as HTMLElement)
  expect(frame.classList.contains('is-minimizing')).toBe(false)
  expect(frame.hidden).toBe(true)
  expect(frame.animations.at(-1)!.playState).toBe('idle')
})

function level(frame: FakeElement) {
  const paint = frame.style.getPropertyValue('--wos-paint-level')
  return Number(paint || frame.style.getPropertyValue('--wos-window-level'))
}

test('two background exits stay between live windows even as the engine compacts twice', () => {
  const { h, frame } = open()
  h.mount(addTerminal('middle'))
  h.mount(addTerminal('front'))
  const back = h.frameOf('first')
  const middle = h.frameOf('middle')
  const front = h.frameOf('front')
  draw(h, { kind: Cmd.RemoveWindow, id: 'middle' })
  draw(h, close)
  expect(level(back)).toBeLessThan(level(frame))
  expect(level(frame)).toBeLessThan(level(middle))
  expect(level(middle)).toBeLessThan(level(front))
  frame.animations.at(-1)!.finish()
  draw(h, { kind: Cmd.UpdateWindow, id: 'front', title: 'Still on top' })
  expect(level(back)).toBeLessThan(level(middle))
  expect(level(middle)).toBeLessThan(level(front))
  middle.animations.at(-1)!.finish()
  expect(front.style.getPropertyValue('--wos-paint-level')).toBe('')
  expect(level(front)).toBe(h.engine.frame.get().windows.get('front')!.zIndex)
})

test('restoring a minimized window during another exit puts it in front', () => {
  const { h, frame } = open()
  h.mount(addTerminal('front'))
  const front = h.frameOf('front')
  draw(h, minimize)
  expect(level(frame)).toBeLessThan(level(front))
  draw(h, { kind: Cmd.RemoveWindow, id: 'front' })
  draw(h, focus)
  expect(level(frame)).toBeGreaterThan(level(front))
  front.animations.at(-1)!.finish()
  expect(frame.style.getPropertyValue('--wos-paint-level')).toBe('')
  expect(frame.inert).toBe(false)
})

for (const [action, command] of [
  ['close', close],
  ['minimize', minimize],
] as const) {
  test(`Floating: raising the back during ${action} keeps both survivors above the departure`, () => {
    const { h, frame } = open()
    h.mount(addTerminal('front'))
    const front = h.frameOf('front')
    draw(h, command)
    expect(level(front)).toBeGreaterThan(level(frame))
    draw(h, { kind: Cmd.Focus, id: 'first' })
    expect(level(h.frameOf('first'))).toBeGreaterThan(level(front))
    expect(level(front)).toBeGreaterThan(level(frame))
  })

  for (const layout of [LayoutMode.Tiling, LayoutMode.Scrolling]) {
    test(`${layout}: ${action} behind a focused tile keeps that tile above the departing fill`, () => {
      const h = createViews({ layout })
      h.mount(addTerminal('first'))
      h.mount(addTerminal('second'))
      h.mount(addTerminal(id, { requested: { maximized: true } }))
      draw(h, { kind: Cmd.Focus, id: 'first' })
      const front = h.frameOf('first')
      const frame = h.frameOf(id)
      expect(level(front)).toBeGreaterThan(level(frame))
      h.doc.defaultView.prefersReducedMotion = false
      draw(h, command)
      expect(frame.animations.at(-1)?.playState).toBe('running')
      expect(level(front)).toBeGreaterThan(level(frame))
    })
  }
}
