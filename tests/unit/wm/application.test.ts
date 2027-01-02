import { expect, test } from 'bun:test'
import {
  DEFAULT_VIEWPORT,
  LayoutConst,
  MAIN_OUTPUT,
  Presentation,
  Refusal,
  ResizeEdge,
  SplitAxis,
  WindowKind,
  WindowStateKey,
  WmCommandKind,
  type ViewportMetrics,
  type WmCommand,
} from '../../../src/wm'
import { addTerminal, addWayland, createEngine, MOBILE_VIEWPORT, placeAt, rectOf } from './harness'

test('app windows take the assigned frame without a Wayland handshake or terminal keys', () => {
  const h = createEngine()
  const id = 'files'
  h.engine.run([
    addTerminal('shell'),
    {
      kind: WmCommandKind.AddWindow,
      id,
      windowKind: WindowKind.App,
      restoreKey: id,
      committed: { width: 320, height: 240 },
    },
  ])
  expect(h.engine.frame.get().keysVisible).toBe(false)
  h.engine.run([{ kind: WmCommandKind.ToggleState, id, state: WindowStateKey.Maximized }])
  const out = h.engine.frame.get().outputs.get(MAIN_OUTPUT)!
  expect(rectOf(h, id)).toEqual({
    x: 0,
    y: 0,
    width: out.viewport.width,
    height: out.viewport.height,
  })
  expect(h.log.configures).toEqual([])
  h.engine.run([{ kind: WmCommandKind.RemoveWindow, id }])
  expect(h.engine.frame.get().keysVisible).toBe(true)
})

const desktop = { ...DEFAULT_VIEWPORT, height: 800 }
const narrow = { ...MOBILE_VIEWPORT, coarsePointer: false }
const settings = {
  kind: WmCommandKind.AddWindow,
  id: 'settings',
  windowKind: WindowKind.App,
  restoreKey: 'settings',
  committed: { width: 850, height: 560 },
} as const

const setViewport = (viewport: ViewportMetrics): WmCommand => ({
  kind: WmCommandKind.SetViewport,
  output: MAIN_OUTPUT,
  viewport,
})

test('a shrinking desktop fits an open app without changing its saved floating frame', () => {
  const h = createEngine({ viewport: desktop })
  h.engine.run([addTerminal('shell'), settings])
  const original = rectOf(h, settings.id)!
  const saved = h.engine.serialize()
  const { persistEpoch } = h.engine.frame.get()
  expect(original.width).toBe(850)

  h.engine.run([setViewport(narrow)])
  expect(h.engine.frame.get().outputs.get(MAIN_OUTPUT)!.presentation).toBe(Presentation.Windows)
  expect(rectOf(h, settings.id)).toEqual({ ...original, x: 0, width: narrow.width })
  expect(h.engine.serialize()).toEqual(saved)
  expect(h.engine.frame.get().persistEpoch).toBe(persistEpoch)

  h.engine.run([setViewport(MOBILE_VIEWPORT)])
  const phone = h.engine.frame.get().outputs.get(MAIN_OUTPUT)!
  expect(phone.presentation).toBe(Presentation.Single)
  expect(rectOf(h, settings.id)).toEqual(phone.appRect!)
  h.engine.run([setViewport(desktop)])
  expect(rectOf(h, settings.id)).toEqual(original)
})

test('an app shifts before it needs to shrink and respects the work area on both axes', () => {
  const h = createEngine({ viewport: desktop })
  h.engine.run([settings])
  const original = rectOf(h, settings.id)!
  h.engine.run([setViewport({ ...desktop, width: 900, height: 640 })])
  expect(rectOf(h, settings.id)).toEqual({ ...original, x: 50, y: 640 - original.height })

  h.engine.run([
    setViewport({
      ...narrow,
      height: 440,
      safeLeft: 12,
      safeRight: 8,
      safeTop: 20,
      keyboardInsetBottom: 60,
    }),
  ])
  expect(rectOf(h, settings.id)).toEqual({ x: 12, y: 20, width: 370, height: 360 })
  h.engine.run([setViewport(desktop)])
  expect(rectOf(h, settings.id)).toEqual(original)
})

test('a user can still move an app partly offscreen, including after a shrink', () => {
  const h = createEngine({ viewport: desktop })
  const { id } = settings
  h.engine.run([settings, placeAt(id, -120, 400)])
  const original = rectOf(h, id)!
  expect(original).toMatchObject({ x: -120, y: 400 })
  h.engine.run([setViewport(narrow)])
  expect(rectOf(h, id)).toEqual({ ...original, width: narrow.width })
  h.engine.run([placeAt(id, 0, 80), setViewport({ ...narrow, safeLeft: 15 })])
  expect(rectOf(h, id)).toMatchObject({ x: 15, y: 80, width: narrow.width - 15 })
  h.engine.run([setViewport(narrow)])
  h.engine.run([placeAt(id, 50, 80)])
  expect(rectOf(h, id)).toMatchObject({ x: 50, y: 80, width: narrow.width })
  h.engine.run([setViewport(desktop)])
  expect(rectOf(h, id)).toEqual({ ...original, x: 50, y: 80 })
})

test('an app moved to another workspace keeps only the overhang the user chose', () => {
  const h = createEngine({ viewport: desktop })
  const { id } = settings
  const workspaceId = 'other'
  h.engine.run([settings, placeAt(id, 150, 400)])
  const placed = rectOf(h, id)!
  h.engine.run([
    { kind: WmCommandKind.CreateWorkspace, output: MAIN_OUTPUT, workspaceId },
    setViewport(narrow),
    { kind: WmCommandKind.MoveToWorkspace, windowId: id, workspaceId },
  ])
  expect(rectOf(h, id)).toEqual({ ...placed, x: 0, width: narrow.width })
  h.engine.run([setViewport(desktop)])
  expect(rectOf(h, id)).toEqual(placed)
})

test('taking a resize grip on a fitted app keeps the opposite edge still', () => {
  const h = createEngine({ viewport: desktop })
  const { id } = settings
  h.engine.run([settings])
  h.engine.run([setViewport(narrow), placeAt(id, 50, 80)])
  const shown = rectOf(h, id)!
  h.engine.run([{ kind: WmCommandKind.BeginResize, id, edge: ResizeEdge.Left }])
  expect(rectOf(h, id)).toEqual(shown)
  h.engine.run([
    { kind: WmCommandKind.PointerDelta, dx: 30, dy: 0 },
    { kind: WmCommandKind.EndInteraction },
  ])
  expect(rectOf(h, id)).toEqual({ ...shown, x: 80, width: shown.width - 30 })
})

test('a keyboard resize starts at the visible width of a fitted app', () => {
  const { id } = settings
  const size = { kind: WmCommandKind.Size, id, axis: SplitAxis.Horizontal } as const
  const h = createEngine({ viewport: desktop })
  h.engine.run([settings])
  h.engine.run([setViewport(narrow)])
  expect(h.engine.check({ ...size, delta: 1 })).toBe(Refusal.AtLimit)
  h.engine.run([{ ...size, delta: -1 }])
  expect(rectOf(h, id)!.width).toBe(narrow.width - 64)
})

test('an app preview matches placement on a narrower output, subject to app limits', () => {
  const h = createEngine({ viewport: desktop })
  const { id } = settings
  const output = 'side'
  h.engine.run([
    { ...settings, contentConstraints: { minHeight: 300 } },
    { kind: WmCommandKind.AttachOutput, id: output, viewport: { ...narrow, height: 260 } },
  ])
  const corner = { x: 0, y: 0 }
  const preview = h.engine.previewFloating(id, output, corner)
  expect(preview).toEqual({
    ...corner,
    width: narrow.width,
    height: 300 + LayoutConst.TitleBarHeightPx,
  })
  h.engine.run([
    { kind: WmCommandKind.MoveToOutput, windowId: id, output },
    placeAt(id, corner.x, corner.y),
  ])
  expect(rectOf(h, id)).toEqual(preview!)
})

test('shrinking a desktop leaves terminal and Wayland frame sizes alone', () => {
  const h = createEngine({ viewport: desktop })
  const { committed } = settings
  h.engine.run([addTerminal('shell', { committed }), addWayland('wl', committed), settings])
  const before = h.log.configures.length
  h.engine.run([setViewport(narrow)])
  for (const id of ['shell', 'wl']) {
    expect(rectOf(h, id)).toMatchObject({
      width: committed.width,
      height: committed.height + LayoutConst.TitleBarHeightPx,
    })
  }
  expect(h.log.configures).toHaveLength(before)
})
