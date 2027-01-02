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
