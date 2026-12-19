import { describe, expect, test } from 'bun:test'
import {
  WlBufferEvent,
  WlCallbackEvent,
  WlDisplayEvent,
  WlOutputTransform,
  WlSurfaceRequest,
  WorkerInType,
  WorkerOutType,
} from '../../../src/compositor/index'
import { installPage, layer, type Page } from './page-harness'
import {
  above,
  ackConfigure,
  below,
  CLIENT,
  commit,
  destroySurface,
  draw,
  hideWindow,
  Id,
  leave,
  makeSubsurface,
  openOther,
  openPopup,
  openWindow,
  place,
  requestFrame,
  setDesync,
  setScale,
  setSync,
  setTransform,
  SMALL,
  surface,
  TINY,
  unmap,
  WIDE,
} from './worker-client'

/** The child at (40, 30) in the window. */
const childInWindow = [makeSubsurface(Id.ChildSub, Id.Child, Id.Parent), place(Id.ChildSub, 40, 30)]
/** The grandchild at (4, 6) in the child. */
const grandchildInChild = [
  makeSubsurface(Id.GrandchildSub, Id.Grandchild, Id.Child),
  place(Id.GrandchildSub, 4, 6),
]

const DISPLAY = 1
const ALL_OF_SMALL = { x: 0, y: 0, width: SMALL, height: SMALL }
const WINDOW_LAYER = layer(Id.Parent, WIDE)
const CHILD_LAYER = layer(Id.Child, SMALL, 40, 30)
const GRANDCHILD_LAYER = layer(Id.Grandchild, TINY, 44, 36)

const drawWindow = draw(Id.Parent, Id.WideBuffer)
const drawChild = draw(Id.Child, Id.SmallBuffer)
const drawGrandchild = draw(Id.Grandchild, Id.TinyBuffer)

/** The window, the child in it and the grandchild in that, all drawn by one commit. */
const drawAll = [childInWindow, grandchildInChild, drawGrandchild, drawChild, drawWindow].flat()
const ALL_LAYERS = [WINDOW_LAYER, CHILD_LAYER, GRANDCHILD_LAYER]

/** Opens the second window, which shows a wide buffer. */
async function openSecondWindow(page: Page): Promise<void> {
  await page.send(openOther)
  await ackConfigure(page.gate, Id.OtherXdg)
  await page.send(draw(Id.Other, Id.WideBuffer))
}

const OTHER_LAYER = layer(Id.Other, WIDE)

const releases = (page: Page, buffer: number) =>
  page.gate
    .events(CLIENT)
    .filter((e) => e.objectId === buffer && e.opcode === WlBufferEvent.Release).length

const answered = (page: Page, callback: number) =>
  page.gate.events(CLIENT).some((e) => e.objectId === callback && e.opcode === WlCallbackEvent.Done)

/** Which parts of its frames a surface has sent to the page. */
const uploads = (page: Page, id: number) =>
  page.gate.emitted
    .flatMap((message) => {
      if (message.type === WorkerOutType.SurfaceTreeCommit) return message.updates
      return message.type === WorkerOutType.SurfaceCommit ? [message.payload] : []
    })
    .filter(({ surfaceId }) => surfaceId === id)
    .map(({ packedRects }) => packedRects)

/** Whether the client may use the id again. */
const isFree = (page: Page, id: number) =>
  page.gate
    .events(CLIENT)
    .some((e) => e.objectId === DISPLAY && e.opcode === WlDisplayEvent.DeleteId && e.args[0] === id)

describe('subsurfaces of subsurfaces', () => {
  const page = installPage()

  test('each shows at its place in its parent, above it', async () => {
    await page().send(drawAll)
    await page().shows({ [Id.Parent]: ALL_LAYERS })
  })

  test('one placed below its parent stays above what is under the parent', async () => {
    await page().send(drawAll, below(Id.GrandchildSub, Id.Child), commit(Id.Child), drawWindow)
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, GRANDCHILD_LAYER, CHILD_LAYER] })
  })

  test('a popup shows a combined commit', async () => {
    await page().send(drawWindow, openPopup)
    await ackConfigure(page().gate, Id.ChildXdg)
    await page().send(grandchildInChild, drawGrandchild, draw(Id.Child, Id.SmallBuffer))
    await page().shows({
      [Id.Parent]: [WINDOW_LAYER],
      [Id.Child]: [layer(Id.Child, SMALL), layer(Id.Grandchild, TINY, 4, 6)],
    })
  })

  test('a popup shows its first frame when its nested surface is already gone', async () => {
    await page().send(drawWindow, openPopup)
    await ackConfigure(page().gate, Id.ChildXdg)
    await page().send(
      grandchildInChild,
      makeSubsurface(Id.InnerSub, Id.Inner, Id.Grandchild),
      draw(Id.Inner, Id.TinyBuffer),
      commit(Id.Grandchild),
      drawChild,
      leave(Id.InnerSub),
      destroySurface(Id.Inner),
    )
    await page().shows({
      [Id.Parent]: [WINDOW_LAYER],
      [Id.Child]: [layer(Id.Child, SMALL)],
    })
  })

  test('one nested after it was shown keeps drawing', async () => {
    await page().send(
      childInWindow,
      makeSubsurface(Id.GrandchildSub, Id.Grandchild, Id.Parent),
      drawChild,
      drawGrandchild,
      drawWindow,
    )
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, CHILD_LAYER, layer(Id.Grandchild, TINY)] })
    await page().send(
      leave(Id.GrandchildSub),
      grandchildInChild,
      draw(Id.Grandchild, Id.SmallBuffer),
      drawChild,
      drawWindow,
    )
    await page().shows({
      [Id.Parent]: [WINDOW_LAYER, CHILD_LAYER, layer(Id.Grandchild, SMALL, 44, 36)],
    })
  })

  test('one that commits together with its desynchronized parent shows with it', async () => {
    await page().send(drawAll, setDesync(Id.ChildSub))
    await page().shows({ [Id.Parent]: ALL_LAYERS })
    await page().send(draw(Id.Grandchild, Id.SmallBuffer), draw(Id.Child, Id.TinyBuffer))
    await page().shows({
      [Id.Parent]: [
        WINDOW_LAYER,
        layer(Id.Child, TINY, 40, 30),
        layer(Id.Grandchild, SMALL, 44, 36),
      ],
    })
  })

  test('each frame of one releases its buffer once', async () => {
    await page().send(drawAll, setDesync(Id.ChildSub), setDesync(Id.GrandchildSub))
    await page().send(drawGrandchild)
    await page().shows({ [Id.Parent]: ALL_LAYERS })
    await page().until(
      () => releases(page(), Id.TinyBuffer) >= 2,
      () => 'both frames to release their buffer',
    )
    expect(releases(page(), Id.TinyBuffer)).toBe(2)
  })

  test('a commit without a buffer gets its frame callback', async () => {
    await page().send(drawAll)
    await page().send(
      setDesync(Id.ChildSub),
      setDesync(Id.GrandchildSub),
      requestFrame(Id.Grandchild, Id.FrameCallback),
      commit(Id.Grandchild),
    )
    await page().until(
      () => answered(page(), Id.FrameCallback),
      () => 'the frame callback',
    )
  })

  test('hiding the one in between hides them both until it draws again', async () => {
    await page().send(drawAll)
    await page().send(unmap(Id.Child), drawWindow)
    await page().shows({ [Id.Parent]: [WINDOW_LAYER] })
    await page().send(drawChild, drawWindow)
    await page().shows({ [Id.Parent]: ALL_LAYERS })
  })
})

describe('subsurfaces that go away', () => {
  const page = installPage()

  const drawTwo = [childInWindow, drawChild, drawWindow].flat()
  const TWO_LAYERS = ALL_LAYERS.slice(0, 2)

  const stages = [
    { stage: 'not committed', requests: [] },
    { stage: 'committed and waiting', requests: [commit(Id.Child)] },
    { stage: 'applied', requests: [setDesync(Id.ChildSub), commit(Id.Child)] },
  ]
  test.each(stages)('take a frame callback along that is $stage', async ({ requests }) => {
    await page().send(drawTwo)
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, CHILD_LAYER] })
    await page().send(requestFrame(Id.Child, Id.FrameCallback), requests, destroySurface(Id.Child))
    expect(isFree(page(), Id.FrameCallback)).toBe(true)
    expect(answered(page(), Id.FrameCallback)).toBe(false)
  })

  const REMOVALS = [
    { what: 'role', of: 'a subsurface', drawn: drawTwo, shown: TWO_LAYERS },
    { what: 'surface', of: 'a subsurface', drawn: drawTwo, shown: TWO_LAYERS },
    { what: 'role', of: 'the parent of a subsurface', drawn: drawAll, shown: ALL_LAYERS },
    { what: 'surface', of: 'the parent of a subsurface', drawn: drawAll, shown: ALL_LAYERS },
  ]
  for (const { what, of, drawn, shown } of REMOVALS) {
    test(`destroying the ${what} of ${of} takes it off the page at once`, async () => {
      await page().send(drawn)
      await page().shows({ [Id.Parent]: shown })
      await page().send(what === 'role' ? leave(Id.ChildSub) : destroySurface(Id.Child))
      await page().shows({ [Id.Parent]: [WINDOW_LAYER] })
    })
  }

  test('one destroyed while the commit that shows it is read does not stay', async () => {
    page().gate.hold(WIDE)
    await page().send(drawAll, destroySurface(Id.Grandchild), leave(Id.ChildSub))
    page().gate.release()
    await page().shows({ [Id.Parent]: [WINDOW_LAYER] })
  })

  /** The child, and another subsurface above it. */
  const drawSiblings = [
    childInWindow,
    drawChild,
    makeSubsurface(Id.InnerSub, Id.Inner, Id.Parent),
    draw(Id.Inner, Id.TinyBuffer),
    drawWindow,
  ].flat()
  const SIBLING_LAYER = layer(Id.Inner, TINY)
  const drawSmallWindow = draw(Id.Parent, Id.SmallBuffer)
  const WITHOUT_CHILD = { [Id.Parent]: [layer(Id.Parent, SMALL), SIBLING_LAYER] }

  async function showSiblings(): Promise<void> {
    await page().send(drawSiblings)
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, CHILD_LAYER, SIBLING_LAYER] })
    expect(page().order(Id.Parent)).toEqual([0, 1, 2])
  }

  test('one destroyed while its window is read takes no place in the order', async () => {
    await showSiblings()
    page().gate.hold(SMALL)
    await page().send(drawSmallWindow)
    await page().gate.reading()
    await page().send(destroySurface(Id.Child))
    page().gate.release()
    await page().shows(WITHOUT_CHILD)
    expect(page().order(Id.Parent)).toEqual([0, 1])
  })

  test('one destroyed while its window is presented takes no place in the order', async () => {
    await showSiblings()
    const { display } = page().host
    display.hold = true
    await page().send(drawWindow)
    await page().until(
      () => display.inFlight > 0,
      () => 'a present',
    )
    await page().send(drawSmallWindow)
    await page().send(destroySurface(Id.Child))
    display.hold = false
    display.settle()
    await page().shows(WITHOUT_CHILD)
    expect(page().order(Id.Parent)).toEqual([0, 1])
  })

  test('a window that hides and shows again shows its subsurfaces as they were', async () => {
    await page().send(drawTwo)
    await page().shows({ [Id.Parent]: TWO_LAYERS })
    await page().send(unmap(Id.Parent), commit(Id.Parent))
    await page().shows({})
    await ackConfigure(page().gate, Id.ParentXdg)
    await page().send(drawWindow)
    await page().shows({ [Id.Parent]: TWO_LAYERS })
  })

  test('a window may get new role objects on the same surface', async () => {
    await page().send(drawWindow)
    await page().shows({ [Id.Parent]: [WINDOW_LAYER] })
    await page().send(hideWindow)
    await page().shows({})
    await page().send(openWindow)
    await ackConfigure(page().gate, Id.ParentXdg)
    await page().send(draw(Id.Parent, Id.SmallBuffer))
    await page().shows({ [Id.Parent]: [layer(Id.Parent, SMALL)] })
  })

  test('role objects may be replaced before the window ever draws', async () => {
    await page().send(hideWindow)
    await page().send(openWindow)
    await ackConfigure(page().gate, Id.ParentXdg)
    await page().send(drawWindow)
    await page().shows({ [Id.Parent]: [WINDOW_LAYER] })
  })
})

describe('subsurfaces that move', () => {
  const page = installPage()

  test('to another window, with the frame they had', async () => {
    await page().send(childInWindow, drawChild, drawWindow)
    await openSecondWindow(page())
    await page().send(
      leave(Id.ChildSub),
      makeSubsurface(Id.InnerSub, Id.Child, Id.Other),
      commit(Id.Other),
    )
    await page().shows({
      [Id.Parent]: [WINDOW_LAYER],
      [Id.Other]: [OTHER_LAYER, layer(Id.Child, SMALL)],
    })
  })

  test('to another window, with their own subsurfaces', async () => {
    await page().send(drawAll)
    await openSecondWindow(page())
    await page().send(
      leave(Id.ChildSub),
      makeSubsurface(Id.InnerSub, Id.Child, Id.Other),
      place(Id.InnerSub, 2, 3),
      commit(Id.Other),
    )
    await page().shows({
      [Id.Parent]: [WINDOW_LAYER],
      [Id.Other]: [OTHER_LAYER, layer(Id.Child, SMALL, 2, 3), layer(Id.Grandchild, TINY, 6, 9)],
    })
  })

  test('while the commit that showed them in the old window is still read', async () => {
    await openSecondWindow(page())
    page().gate.hold(WIDE)
    await page().send(drawAll)
    await page().gate.reading()
    await page().send(
      leave(Id.ChildSub),
      makeSubsurface(Id.InnerSub, Id.Child, Id.Other),
      commit(Id.Other),
    )
    page().gate.release()
    await page().shows({
      [Id.Other]: [OTHER_LAYER, layer(Id.Child, SMALL), layer(Id.Grandchild, TINY, 4, 6)],
      [Id.Parent]: [WINDOW_LAYER],
    })
  })

  test('only with a commit of the window, also when they are desynchronized', async () => {
    await page().send(childInWindow, setDesync(Id.ChildSub), drawChild, drawWindow)
    await page().send(place(Id.ChildSub, 10, 20), draw(Id.Child, Id.TinyBuffer))
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, layer(Id.Child, TINY, 40, 30)] })
    await page().send(commit(Id.Parent))
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, layer(Id.Child, TINY, 10, 20)] })
  })

  test('with a commit of the window that has no damage', async () => {
    await page().send(childInWindow, drawChild, drawWindow)
    await page().send(place(Id.ChildSub, 10, 20), commit(Id.Parent))
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, layer(Id.Child, SMALL, 10, 20)] })
  })
})

describe('the order of subsurfaces', () => {
  const page = installPage()
  const inner = [makeSubsurface(Id.InnerSub, Id.Inner, Id.Parent)]
  const siblings = [
    childInWindow,
    makeSubsurface(Id.GrandchildSub, Id.Grandchild, Id.Parent),
    inner,
    drawChild,
    drawGrandchild,
    draw(Id.Inner, Id.TinyBuffer),
  ].flat()
  const GRANDCHILD = layer(Id.Grandchild, TINY)
  const INNER = layer(Id.Inner, TINY)

  test('is the order they were made in, above the window', async () => {
    await page().send(siblings, drawWindow)
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, CHILD_LAYER, GRANDCHILD, INNER] })
  })

  test('below the window is kept as the client asked', async () => {
    await page().send(
      siblings,
      below(Id.ChildSub, Id.Parent),
      below(Id.GrandchildSub, Id.Child),
      above(Id.InnerSub, Id.Grandchild),
      drawWindow,
    )
    await page().shows({ [Id.Parent]: [GRANDCHILD, INNER, CHILD_LAYER, WINDOW_LAYER] })
  })
})

describe('synchronized subsurfaces', () => {
  const page = installPage()

  test('show their waiting frame when they become desynchronized', async () => {
    await page().send(childInWindow, drawWindow)
    await page().shows({ [Id.Parent]: [WINDOW_LAYER] })
    await page().send(drawChild, setDesync(Id.ChildSub))
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, CHILD_LAYER] })
  })

  test('release what waits below them when they become desynchronized', async () => {
    await page().send(drawAll, setDesync(Id.GrandchildSub), draw(Id.Grandchild, Id.SmallBuffer))
    await page().shows({ [Id.Parent]: ALL_LAYERS })
    await page().send(setDesync(Id.ChildSub))
    await page().shows({
      [Id.Parent]: [WINDOW_LAYER, CHILD_LAYER, layer(Id.Grandchild, SMALL, 44, 36)],
    })
  })

  test('keep their waiting frame when the next commit brings none', async () => {
    await page().send(childInWindow, drawWindow, drawChild)
    await page().send(
      setDesync(Id.ChildSub),
      requestFrame(Id.Child, Id.FrameCallback),
      commit(Id.Child),
    )
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, CHILD_LAYER] })
  })

  test('pass their mode on, so a desynchronized child waits too', async () => {
    await page().send(childInWindow, grandchildInChild, setDesync(Id.GrandchildSub))
    await page().send(drawChild, drawWindow)
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, CHILD_LAYER] })
    await page().send(drawGrandchild, draw(Id.Parent, Id.SmallBuffer))
    await page().shows({ [Id.Parent]: [layer(Id.Parent, SMALL), CHILD_LAYER] })
    await page().send(commit(Id.Child), drawWindow)
    await page().shows({ [Id.Parent]: ALL_LAYERS })
  })

  test('take a child frame along only when they commit after it', async () => {
    await page().send(drawAll)
    await page().send(
      draw(Id.Child, Id.TinyBuffer),
      draw(Id.Grandchild, Id.SmallBuffer),
      draw(Id.Parent, Id.SmallBuffer),
    )
    await page().shows({
      [Id.Parent]: [layer(Id.Parent, SMALL), layer(Id.Child, TINY, 40, 30), GRANDCHILD_LAYER],
    })
    await page().send(commit(Id.Child), commit(Id.Parent))
    await page().shows({
      [Id.Parent]: [
        layer(Id.Parent, SMALL),
        layer(Id.Child, TINY, 40, 30),
        layer(Id.Grandchild, SMALL, 44, 36),
      ],
    })
  })

  test('take along a child that they got while an earlier commit waits', async () => {
    await page().send(
      childInWindow,
      drawChild,
      grandchildInChild,
      drawGrandchild,
      drawChild,
      drawWindow,
    )
    await page().shows({ [Id.Parent]: ALL_LAYERS })
  })

  test('take the place of a child along from when they committed', async () => {
    await page().send(drawAll)
    await page().send(
      place(Id.GrandchildSub, 1, 1),
      commit(Id.Child),
      place(Id.GrandchildSub, 9, 9),
      draw(Id.Parent, Id.SmallBuffer),
    )
    await page().shows({
      [Id.Parent]: [layer(Id.Parent, SMALL), CHILD_LAYER, layer(Id.Grandchild, TINY, 41, 31)],
    })
  })

  test('release the waiting buffer that a newer one replaces', async () => {
    await page().send(childInWindow, drawWindow, drawChild, draw(Id.Child, Id.TinyBuffer))
    await page().send(drawWindow)
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, layer(Id.Child, TINY, 40, 30)] })
    expect(releases(page(), Id.SmallBuffer)).toBe(1)
  })

  test('release two waiting buffers once each when both apply together', async () => {
    const wide = draw(Id.Grandchild, Id.WideBuffer)
    await page().send(drawAll)
    await page().send(draw(Id.Grandchild, Id.SmallBuffer), commit(Id.Child), wide)
    const before = [Id.SmallBuffer, Id.WideBuffer].map((id) => releases(page(), id))
    page().gate.hold(SMALL)
    await page().send(setDesync(Id.GrandchildSub), setDesync(Id.ChildSub))
    await page().gate.reading()
    expect(releases(page(), Id.SmallBuffer)).toBe(before[0]!)
    page().gate.release()
    await page().shows({
      [Id.Parent]: [WINDOW_LAYER, CHILD_LAYER, layer(Id.Grandchild, WIDE, 44, 36)],
    })
    await page().send()
    const after = [Id.SmallBuffer, Id.WideBuffer].map((id) => releases(page(), id))
    expect(after).toEqual(before.map((count) => count + 1))
  })

  const shownBetween = {
    'another size': draw(Id.Child, Id.TinyBuffer),
    'another scale': [setScale(Id.Child, 2), drawChild, setScale(Id.Child, 1)].flat(),
    nothing: unmap(Id.Child),
  }
  for (const [what, between] of Object.entries(shownBetween)) {
    test(`send all of a frame after one that waited and showed ${what}`, async () => {
      await page().send(childInWindow, drawChild, drawWindow)
      await page().shows({ [Id.Parent]: [WINDOW_LAYER, CHILD_LAYER] })
      const before = uploads(page(), Id.Child).length
      const patch = [
        surface(Id.Child, WlSurfaceRequest.Attach, [Id.SmallBuffer, 0, 0]),
        surface(Id.Child, WlSurfaceRequest.DamageBuffer, [0, 0, 1, 1]),
        commit(Id.Child),
      ]
      await page().send(between, patch, commit(Id.Parent))
      await page().until(
        () => uploads(page(), Id.Child).length > before,
        () => 'the last frame',
      )
      expect(uploads(page(), Id.Child).slice(before)).toMatchObject([[ALL_OF_SMALL]])
    })
  }

  const changesAndBack = {
    scale: [setScale(Id.Grandchild, 2), setScale(Id.Grandchild, 1)],
    transform: [
      setTransform(Id.Grandchild, WlOutputTransform.V180),
      setTransform(Id.Grandchild, WlOutputTransform.Normal),
    ],
  } as const
  for (const [what, [change, back]] of Object.entries(changesAndBack)) {
    test(`send all of a frame after one that had its ${what} from a commit further up`, async () => {
      await page().send(childInWindow, grandchildInChild)
      await page().send(draw(Id.Grandchild, Id.SmallBuffer), drawChild, drawWindow)
      const frames = () => uploads(page(), Id.Grandchild).filter((rects) => rects.length > 0)
      await page().until(
        () => frames().length === 1,
        () => 'the first frame',
      )
      // The child takes the change along, and waits for the window with it.
      await page().send(change, commit(Id.Grandchild), commit(Id.Child))
      const attach = surface(Id.Grandchild, WlSurfaceRequest.Attach, [Id.SmallBuffer, 0, 0])
      const half = surface(Id.Grandchild, WlSurfaceRequest.Damage, [0, 0, SMALL / 2, SMALL / 2])
      const corner = surface(Id.Grandchild, WlSurfaceRequest.DamageBuffer, [0, 0, 1, 1])
      await page().send(attach, half, commit(Id.Grandchild))
      await page().send(back, attach, corner, commit(Id.Grandchild))
      await page().send(commit(Id.Parent), commit(Id.Child), commit(Id.Parent))
      await page().until(
        () => frames().length === 2,
        () => 'the last frame',
      )
      expect(frames().at(-1)).toMatchObject([ALL_OF_SMALL])
    })
  }

  test('are synchronized again after set_sync', async () => {
    await page().send(drawAll, setDesync(Id.ChildSub), setSync(Id.ChildSub))
    await page().send(draw(Id.Child, Id.TinyBuffer), draw(Id.Parent, Id.SmallBuffer))
    await page().shows({
      [Id.Parent]: [layer(Id.Parent, SMALL), layer(Id.Child, TINY, 40, 30), GRANDCHILD_LAYER],
    })
  })
})

describe('subsurfaces that draw before they are placed', () => {
  const page = installPage()

  test('keep a frame drawn before the commit that adds them', async () => {
    await page().send(drawWindow)
    await page().send(childInWindow, setDesync(Id.ChildSub), drawChild)
    await page().send(commit(Id.Parent))
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, CHILD_LAYER] })
  })

  test('keep a frame drawn before they had a role', async () => {
    await page().send(drawWindow, drawChild)
    await page().send(childInWindow, commit(Id.Parent))
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, CHILD_LAYER] })
  })

  test('show at their place when the window commit that adds them has no damage', async () => {
    await page().send(drawWindow)
    await page().send(childInWindow, commit(Id.Parent), setDesync(Id.ChildSub), drawChild)
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, CHILD_LAYER] })
  })
})

describe('what a subsurface needs from the worker', () => {
  const page = installPage()

  test('a refresh requested while a frame is read uploads the next one in full', async () => {
    await page().send(drawWindow)
    await page().shows({ [Id.Parent]: [WINDOW_LAYER] })
    const patch = [
      surface(Id.Parent, WlSurfaceRequest.Attach, [Id.WideBuffer, 0, 0]),
      surface(Id.Parent, WlSurfaceRequest.DamageBuffer, [0, 0, 1, 1]),
      commit(Id.Parent),
    ]
    page().gate.hold(WIDE)
    await page().send(patch)
    await page().gate.reading()
    const shownBefore = page().host.display.presents
    const [incarnation] = page().gate.emitted.flatMap((message) =>
      message.type === WorkerOutType.ToplevelRegistered
        ? [message.registration.surfaceIncarnation]
        : [],
    )
    page().gate.session.handleMessage({
      type: WorkerInType.SurfaceFullRefresh,
      connectionGen: CLIENT,
      surfaceId: Id.Parent,
      surfaceIncarnation: incarnation!,
    })
    page().gate.release()
    await page().until(
      () => page().host.display.presents > shownBefore,
      () => 'the patched frame',
    )
    const [frame] = page().host.display.visible.values()
    expect(frame?.pixels.byteLength).toBe(WIDE * WIDE * 4)
  })
})
