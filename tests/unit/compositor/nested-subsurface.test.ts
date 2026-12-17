import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  WlBufferEvent,
  WlCallbackEvent,
  WlSubsurfaceRequest,
  WlSurfaceRequest,
  WorkerInType,
} from '../../../src/compositor/index'
import { createHostHarness, installHostGlobals, type HostHarness } from './host-harness'
import {
  ackConfigure,
  CLIENT,
  commit,
  draw,
  Id,
  makeSubsurface,
  openPopup,
  openWindow,
  setup,
  SMALL,
  subsurface,
  surface,
  TINY,
  unmap,
  WIDE,
} from './worker-client'
import { createReadGate, type ReadGate } from './worker-harness'

/** A window with a subsurface, which has the grandchild as a subsurface of its own. */
const levels = [
  makeSubsurface(Id.ChildSub, Id.Child, Id.Parent),
  makeSubsurface(Id.GrandchildSub, Id.Grandchild, Id.Child),
]
const requestFrame = (id: number) => surface(id, WlSurfaceRequest.Frame, [Id.FrameCallback])

describe('a subsurface of a subsurface, from the client to the screen', () => {
  const frames = installHostGlobals()
  let gate: ReadGate
  let host: HostHarness

  beforeEach(async () => {
    host = createHostHarness()
    gate = createReadGate((message) => host.deliver(message))
    gate.connect(CLIENT)
    await gate.send(CLIENT, setup.concat(openWindow))
    await ackConfigure(gate, Id.ParentXdg)
  })

  afterEach(() => {
    gate.dispose()
    host.dispose()
  })

  /** The width of each frame on screen, which names its buffer. */
  const shown = () => Array.from(host.display.visible.values(), (frame) => frame.width)
  const shows = (widths: readonly number[]) =>
    gate.waitFor(() => String(shown()) === String(widths), `frames ${widths}, not ${shown()}`)
  const releases = (buffer: number) =>
    gate.events(CLIENT).filter((e) => e.objectId === buffer && e.opcode === WlBufferEvent.Release)
  const answered = (callback: number) =>
    gate.events(CLIENT).some((e) => e.objectId === callback && e.opcode === WlCallbackEvent.Done)

  /** Runs the page's animation frames and passes the worker what the host sends for them. */
  function runFrame(): void {
    frames.tick()
    for (const message of host.posted.splice(0)) {
      if (message.type === WorkerInType.FrameTick) gate.session.handleMessage(message)
    }
  }

  test('a popup that commits together with one still shows its new frame', async () => {
    await gate.send(CLIENT, draw(Id.Parent, Id.WideBuffer).concat(openPopup))
    await ackConfigure(gate, Id.ChildXdg)
    await gate.send(CLIENT, draw(Id.Child, Id.WideBuffer))
    await shows([WIDE, WIDE])

    await gate.send(CLIENT, [
      makeSubsurface(Id.GrandchildSub, Id.Grandchild, Id.Child),
      makeSubsurface(Id.InnerSub, Id.Inner, Id.Grandchild),
      commit(Id.Grandchild),
    ])
    const redraw = draw(Id.Inner, Id.TinyBuffer).concat(draw(Id.Child, Id.SmallBuffer))
    await gate.send(CLIENT, redraw)
    await shows([WIDE, SMALL])
  })

  test('a desynchronized subsurface that commits together with one shows its new frame', async () => {
    const desync = subsurface(Id.ChildSub, WlSubsurfaceRequest.SetDesync)
    await gate.send(CLIENT, levels.concat(desync, draw(Id.Parent, Id.WideBuffer)))
    await gate.send(CLIENT, draw(Id.Child, Id.WideBuffer))
    await shows([WIDE, WIDE])
    const redraw = draw(Id.Grandchild, Id.TinyBuffer).concat(draw(Id.Child, Id.SmallBuffer))
    await gate.send(CLIENT, redraw)
    await shows([WIDE, SMALL])
  })

  test('a window that commits together with one shows every other surface', async () => {
    await gate.send(
      CLIENT,
      levels.concat(
        draw(Id.Grandchild, Id.TinyBuffer),
        draw(Id.Child, Id.SmallBuffer),
        draw(Id.Parent, Id.WideBuffer),
      ),
    )
    await shows([WIDE, SMALL])
    expect(releases(Id.TinyBuffer)).toHaveLength(1)
  })

  test('its own commits stay off screen, release each buffer once and get their frame callback', async () => {
    const desync = [Id.ChildSub, Id.GrandchildSub].map((id) =>
      subsurface(id, WlSubsurfaceRequest.SetDesync),
    )
    await gate.send(
      CLIENT,
      levels.concat(desync, draw(Id.Parent, Id.WideBuffer), draw(Id.Child, Id.SmallBuffer)),
    )
    await shows([WIDE, SMALL])
    runFrame()

    await gate.send(CLIENT, draw(Id.Grandchild, Id.TinyBuffer))
    await gate.send(CLIENT, [requestFrame(Id.Grandchild), ...draw(Id.Grandchild, Id.TinyBuffer)])
    await gate.waitFor(() => frames.pending > 0, 'the host to want a frame')
    expect(answered(Id.FrameCallback)).toBe(false)
    runFrame()
    await gate.waitFor(() => answered(Id.FrameCallback), 'the frame callback')
    expect(releases(Id.TinyBuffer)).toHaveLength(2)
    expect(shown()).toEqual([WIDE, SMALL])
  })

  test('a subsurface that moves below another one can still leave the screen', async () => {
    await gate.send(CLIENT, [
      makeSubsurface(Id.ChildSub, Id.Child, Id.Parent),
      makeSubsurface(Id.GrandchildSub, Id.Grandchild, Id.Parent),
      ...draw(Id.Child, Id.SmallBuffer),
      ...draw(Id.Grandchild, Id.TinyBuffer),
      ...draw(Id.Parent, Id.WideBuffer),
    ])
    await shows([WIDE, SMALL, TINY])
    await gate.send(CLIENT, [
      subsurface(Id.GrandchildSub, WlSubsurfaceRequest.Destroy),
      makeSubsurface(Id.InnerSub, Id.Grandchild, Id.Child),
      ...unmap(Id.Grandchild),
      commit(Id.Child),
      commit(Id.Parent),
    ])
    await shows([WIDE, SMALL])
  })
})
