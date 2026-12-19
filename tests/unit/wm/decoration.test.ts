import { expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  LayoutConst,
  LayoutMode,
  MAIN_OUTPUT,
  Refusal,
  ResizeEdge,
  ShellMode,
  SplitAxis,
  WindowStateKey,
  WmCommandKind as Command,
  WmEngine,
  type WindowConfigure,
  type WmCommand,
} from '../../../src/wm/core'
import { addWayland, ManualClock, MOBILE_VIEWPORT, placeAt } from './harness'

const TITLE = 44
const SIZE = { width: 320, height: 240 }
const ID = 'client'
const output = MAIN_OUTPUT
const noop = () => {}

function host(titleBarHeightPx: number) {
  const asked: WindowConfigure[] = []
  const engine = new WmEngine(
    {
      configure: (event) => asked.push(event),
      focusChanged: noop,
      focusRefreshed: noop,
      closeRequested: noop,
      layerDismissed: noop,
      arranged: noop,
    },
    { titleBarHeightPx, clock: new ManualClock() },
  )
  const view = () => engine.frame.get().windows.get(ID)!
  const run = (...commands: WmCommand[]) => engine.run(commands)
  const last = () => asked.at(-1)!
  const answer = (size = last().size) =>
    run({ kind: Command.CommitSize, id: ID, ...size, answers: last().serial })
  return { engine, asked, view, run, last, answer }
}

test('the host rejects a nonpositive or fractional title height', () => {
  for (const value of [0, -1, 1.5, NaN, Infinity]) expect(() => host(value)).toThrow(RangeError)
})

test('content limits, resize anchors and client answers use the same title height', () => {
  const { run, view, last, answer, asked, engine } = host(TITLE)
  run(addWayland(ID, SIZE, { contentConstraints: { minHeight: 160, maxHeight: 300 } }))
  expect(view().rect.height).toBe(SIZE.height + TITLE)
  expect(last().size).toEqual(SIZE)
  expect(engine.get(ID)?.constraints).toMatchObject({ minHeight: 204, maxHeight: 344 })
  const start = view().rect
  run(
    { kind: Command.BeginResize, id: ID, edge: ResizeEdge.Top },
    { kind: Command.PointerDelta, dx: 0, dy: -120 },
  )
  expect(last().size.height).toBe(300)
  expect(view().rect).toEqual(start)
  answer()
  expect(view().rect).toMatchObject({ y: start.y - 60, height: 344 })
  run({ kind: Command.EndInteraction })
  const count = asked.length
  answer({ width: 325, height: 220 })
  expect(view().rect).toMatchObject({ width: 325, height: 264 })
  expect(asked).toHaveLength(count)
  run({ kind: Command.UpdateWindow, id: ID, contentConstraints: { maxHeight: 190 } })
  expect(last().size.height).toBe(190)
  expect(engine.get(ID)?.constraints).toMatchObject({ minHeight: 204, maxHeight: 234 })
  run({ kind: Command.UpdateWindow, id: ID, contentConstraints: { minHeight: 0, maxHeight: 0 } })
  expect(engine.get(ID)?.constraints).toMatchObject({ minHeight: 120, maxHeight: 0 })
})

const TALL = 200
const ONE_ROW = { width: 320, height: 1 }
const smallWindow = addWayland(ID, ONE_ROW, { restoreKey: 'wl:editor:0' })
const shrink = { kind: Command.Size, id: ID, axis: SplitAxis.Vertical, delta: -1 } as const

test('a tall title leaves a client row at the floating limit and the next grow takes effect', () => {
  const { run, engine, view, last, answer, asked } = host(TALL)
  run(smallWindow)
  answer()
  expect(engine.check(shrink)).toBe(Refusal.AtLimit)
  run(shrink, shrink)
  expect(asked).toHaveLength(1)
  expect(engine.serialize().windows[0]!.rect).toEqual(view().rect)
  run({ ...shrink, delta: 1 })
  expect(last().size.height).toBe(65)
  expect(view().rect.height).toBe(201)
  answer()
  expect(view().rect.height).toBe(265)
})

test('a restored frame shorter than the new title opens at the floating limit', () => {
  const before = host(LayoutConst.TitleBarHeightPx)
  before.run(smallWindow)
  const snapshot = before.engine.serialize()
  expect(snapshot.windows[0]!.rect?.height).toBe(120)
  const { run, engine, view, last } = host(TALL)
  run({ kind: Command.Restore, snapshot }, smallWindow)
  expect(view().rect.height).toBe(201)
  expect(last().size).toEqual(ONE_ROW)
  expect(engine.serialize().windows[0]!.rect).toEqual(view().rect)
  expect(engine.check(shrink)).toBe(Refusal.AtLimit)
})

test('omitting, setting and clearing client limits keeps room for the tall title', () => {
  const { run, engine, last, answer, view } = host(TALL)
  run({ ...smallWindow, contentConstraints: { minHeight: 0, maxHeight: 0 } })
  const limits = (minHeight: number, maxHeight: number) =>
    expect(engine.get(ID)?.constraints).toMatchObject({ minHeight, maxHeight })
  const update = (contentConstraints: { minHeight?: number; maxHeight?: number }) =>
    run({ kind: Command.UpdateWindow, id: ID, contentConstraints })
  limits(201, 0)
  update({ minHeight: 2, maxHeight: 10 })
  limits(202, 210)
  answer()
  expect(view().rect.height).toBe(202)
  update({ minHeight: 0 })
  limits(201, 210)
  run({ ...shrink, delta: 1 })
  expect(last().size.height).toBe(10)
  answer()
  update({ minHeight: 3 })
  update({ maxHeight: 0 })
  limits(203, 0)
  run(shrink)
  expect(last().size.height).toBe(3)
  answer()
  update({ minHeight: 0, maxHeight: 0 })
  run(shrink)
  expect(last().size).toEqual(ONE_ROW)
  answer()
  expect(view().rect.height).toBe(201)
  expect(engine.check(shrink)).toBe(Refusal.AtLimit)
})

test('an edge drag keeps a reflowed client height with a taller title', () => {
  const { run, view, answer, last } = host(TITLE)
  run(addWayland(ID, SIZE))
  run(
    { kind: Command.BeginResize, id: ID, edge: ResizeEdge.Right },
    { kind: Command.PointerDelta, dx: -40, dy: 0 },
  )
  answer({ width: 280, height: 300 })
  expect(view().rect.height).toBe(300 + TITLE)
  run({ kind: Command.PointerDelta, dx: -20, dy: 0 })
  expect(last().size).toEqual({ width: 260, height: 300 })
  run({ kind: Command.EndInteraction })
  expect(last().size).toEqual({ width: 260, height: 300 })
})

test('restore and movement keep a custom title reachable on each output', () => {
  const before = host(LayoutConst.TitleBarHeightPx)
  const open = addWayland(ID, SIZE, { restoreKey: 'wl:editor:0' })
  before.run(open, placeAt(ID, 0, 10000))
  const { run, view, last } = host(TITLE)
  run({ kind: Command.Restore, snapshot: before.engine.serialize() }, open)
  expect(view().rect.y).toBe(DEFAULT_VIEWPORT.height - TITLE)
  expect(last().size.height).toBe(SIZE.height + LayoutConst.TitleBarHeightPx - TITLE)
  const other = 'second'
  const viewport = { ...DEFAULT_VIEWPORT, height: 490 }
  run(
    { kind: Command.AttachOutput, id: other, viewport },
    { kind: Command.MoveToOutput, windowId: ID, output: other },
    placeAt(ID, 0, 10000),
  )
  expect(view().rect.y).toBe(viewport.height - TITLE)
  expect(view().titleBarHeightPx).toBe(TITLE)
})

test('effective title, client size and visibility agree on tiny tiles and across layouts', () => {
  const { run, view, last } = host(TITLE)
  run(addWayland(ID, SIZE))
  function check(title: number) {
    const { rect, titleBarHeightPx } = view()
    expect(titleBarHeightPx).toBe(title)
    expect(last().size).toEqual({ width: rect.width, height: rect.height - title })
  }
  for (const layout of [LayoutMode.Scrolling, LayoutMode.Tiling]) {
    run({ kind: Command.SetLayout, output, layout })
    check(TITLE)
  }
  for (const height of [24, 1, TITLE, TITLE + 1, 360]) {
    const viewport = { ...DEFAULT_VIEWPORT, height: height + 2 * LayoutConst.DesktopPaddingPx }
    run({ kind: Command.SetViewport, output, viewport })
    expect(view().rect.height).toBe(height)
    check(Math.min(height - 1, TITLE))
  }
  run({ kind: Command.ToggleState, id: ID, state: WindowStateKey.Maximized })
  check(TITLE)
  const full = { kind: Command.ToggleState, id: ID, state: WindowStateKey.Fullscreen } as const
  run(full)
  check(0)
  run(full, { kind: Command.SetViewport, output, viewport: MOBILE_VIEWPORT })
  check(0)
  run(
    { kind: Command.SetViewport, output, viewport: DEFAULT_VIEWPORT },
    { kind: Command.SetShell, shell: ShellMode.Console },
  )
  check(0)
  run({ kind: Command.SetShell, shell: ShellMode.Desktop })
  check(TITLE)
})
