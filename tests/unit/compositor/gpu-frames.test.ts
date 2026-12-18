import { beforeEach, describe, expect, test } from 'bun:test'
import { WlSurfaceRequest } from '../../../src/compositor/index'
import { GpuPainter } from './gpu-painter'
import { installPage, layer, recordSizes } from './page-harness'
import { boxAround } from './wayland-model'
import {
  commit,
  createBuffer,
  draw,
  Id,
  makeSubsurface,
  place,
  setGeometry,
  setScale,
  SMALL,
  surface,
  TINY,
  unmap,
  WIDE,
} from './worker-client'

const square = (size: number) => ({ x: 0, y: 0, width: size, height: size })
/** A frame of 320 by 320 with a shadow of 10 around its window. */
const FRAME = 320
const WINDOW = { x: 10, y: 10, width: 300, height: 300 }
const BIGGER_FRAME = 420
const BIGGER_WINDOW = { x: 10, y: 10, width: 400, height: 400 }
const biggerGeometry = setGeometry(Id.ParentXdg, BIGGER_WINDOW)

describe('a window drawn with WebGPU', () => {
  const page = installPage()
  let window: GpuPainter

  beforeEach(async () => {
    window = new GpuPainter(page(), Id.Parent)
    await window.bind()
    await page().send(window.draw(FRAME, setGeometry(Id.ParentXdg, WINDOW)))
    await page().shows({ [Id.Parent]: [layer(Id.Parent, FRAME)] })
    expect(page().window(Id.Parent)).toEqual(WINDOW)
    page().gpu.hold = true
  })

  const inFlight = (count: number) =>
    page().until(
      () => page().gpu.inFlight === count,
      () => `${count} frames on their way`,
    )

  const expectUnchanged = () => {
    expect(page().screen()).toEqual({ [Id.Parent]: [layer(Id.Parent, FRAME)] })
    expect(page().boxes(Id.Parent)).toMatchObject([{ box: square(FRAME) }])
    expect(page().window(Id.Parent)).toEqual(WINDOW)
  }

  test('keeps its size and answers nothing while the frame for a new size gets lost', async () => {
    const sizes = recordSizes(page())
    await page().maximize(true)
    await window.bind()
    await page().send(window.draw(BIGGER_FRAME, biggerGeometry))
    await inFlight(1)
    expectUnchanged()

    // The next size takes the binding away, and with it the frame.
    await page().maximize(false)
    await inFlight(0)
    await page().send()
    expectUnchanged()
    await page().send(commit(Id.Parent))
    await page().send(biggerGeometry, commit(Id.Parent))
    expectUnchanged()
    expect(sizes()).toEqual([])

    await window.bind()
    page().gpu.hold = false
    await page().send(window.draw(BIGGER_FRAME))
    await page().shows({ [Id.Parent]: [layer(Id.Parent, BIGGER_FRAME)] })
    expect(page().window(Id.Parent)).toEqual(BIGGER_WINDOW)
    expect(sizes()).toMatchObject([{ width: 400, height: 400 }])
  })

  test('keeps its size once the client may use no WebGPU any more', async () => {
    const sizes = recordSizes(page())
    page().gpu.revokeAccess()
    // The client has not heard of it yet when it commits the first of these.
    await page().send(window.draw(BIGGER_FRAME, biggerGeometry))
    expectUnchanged()
    page().step()
    await page().send(window.draw(BIGGER_FRAME, biggerGeometry))
    await page().send(biggerGeometry, commit(Id.Parent))
    expectUnchanged()
    expect(sizes()).toEqual([])

    await page().send(window.unbind(), draw(Id.Parent, Id.WideBuffer))
    await page().shows({ [Id.Parent]: [layer(Id.Parent, WIDE)] })
    expect(sizes()).toHaveLength(1)
  })

  test('keeps its size when the scale comes with a frame that is lost', async () => {
    await page().send(window.draw(BIGGER_FRAME, setScale(Id.Parent, 2)), window.unbind())
    await page().send(commit(Id.Parent))
    expectUnchanged()
    await window.bind()
    await page().send(window.drawUnbound(BIGGER_FRAME, setScale(Id.Parent, 4)))
    await page().send(commit(Id.Parent))
    expectUnchanged()

    page().gpu.hold = false
    await window.bind()
    await page().send(window.draw(BIGGER_FRAME))
    await page().shows({ [Id.Parent]: [layer(Id.Parent, BIGGER_FRAME)] })
    expect(page().boxes(Id.Parent)).toMatchObject([{ box: square(BIGGER_FRAME / 4) }])
  })

  test('takes the size of a frame that shows just before its binding ends', async () => {
    await page().send(window.draw(BIGGER_FRAME, biggerGeometry))
    await inFlight(1)
    page().gpu.publish()
    await page().send(window.unbind())
    await inFlight(0)
    await page().send()
    expect(page().screen()).toEqual({ [Id.Parent]: [layer(Id.Parent, BIGGER_FRAME)] })
    expect(page().boxes(Id.Parent)).toMatchObject([{ box: square(BIGGER_FRAME) }])
    expect(page().window(Id.Parent)).toEqual(BIGGER_WINDOW)
  })
})

describe('a window whose first WebGPU frame is lost', () => {
  const page = installPage()

  test('opens with the next one, whatever its subsurface shows', async () => {
    const window = new GpuPainter(page(), Id.Parent)
    await window.bind()
    page().gpu.hold = true
    await page().send(
      makeSubsurface(Id.ChildSub, Id.Child, Id.Parent),
      draw(Id.Child, Id.SmallBuffer),
      window.draw(WIDE),
    )
    const isLost = () => {
      page().gpu.drop()
      return page().host.display.presents + page().host.display.visible.size > 0
    }
    await page().until(isLost, () => 'the subsurface to have its frame')
    expect(page().window(Id.Parent)).toBeNull()
    expect(page().screen()).toEqual({})

    page().gpu.hold = false
    await window.bind()
    await page().send(window.draw(WIDE))
    await page().shows({ [Id.Parent]: [layer(Id.Parent, WIDE), layer(Id.Child, SMALL)] })
    expect(page().window(Id.Parent)).toEqual(square(WIDE))
  })
})

describe('a WebGPU frame that is lost before its commit, between SHM frames', () => {
  const page = installPage()
  const attachAgain = surface(Id.Parent, WlSurfaceRequest.Attach, [Id.WideBuffer, 0, 0])
  let window: GpuPainter

  beforeEach(async () => {
    window = new GpuPainter(page(), Id.Parent)
    await window.bind()
  })

  test('does not resize the SHM frame that is still read', async () => {
    const { gate } = page()
    gate.hold(WIDE)
    await page().send(draw(Id.Parent, Id.WideBuffer))
    await gate.reading()
    await page().send(window.drawUnbound(BIGGER_FRAME, setScale(Id.Parent, 2)))
    await page().send(commit(Id.Parent))
    gate.release()
    await page().shows({ [Id.Parent]: [layer(Id.Parent, WIDE)] })
    await page().send()
    expect(page().boxes(Id.Parent)).toMatchObject([{ box: square(WIDE) }])
    expect(page().releases(Id.WideBuffer)).toBe(1)
  })

  test('leaves its window geometry to the next frame, also one without damage', async () => {
    const geometry = { x: 2, y: 2, width: 6, height: 6 }
    await page().send(draw(Id.Parent, Id.WideBuffer))
    await page().shows({ [Id.Parent]: [layer(Id.Parent, WIDE)] })
    await page().send(window.drawUnbound(WIDE, setGeometry(Id.ParentXdg, geometry)))
    expect(page().window(Id.Parent)).toEqual(square(WIDE))

    await page().send(attachAgain, commit(Id.Parent))
    await page().until(
      () => page().window(Id.Parent)?.width === geometry.width,
      () => 'the window geometry',
    )
    expect(page().window(Id.Parent)).toEqual(geometry)
  })

  describe('while its subsurface waits for the parent', () => {
    let child: GpuPainter

    const shows = async (size: number, box = size) => {
      await page().shows({ [Id.Parent]: [layer(Id.Parent, WIDE), layer(Id.Child, size)] })
      await page().send()
      expect(page().boxes(Id.Parent)).toMatchObject([{ box: square(WIDE) }, { box: square(box) }])
    }

    beforeEach(async () => {
      child = new GpuPainter(page(), Id.Child)
      await child.bind()
      await page().send(
        makeSubsurface(Id.ChildSub, Id.Child, Id.Parent),
        draw(Id.Child, Id.TinyBuffer),
        draw(Id.Parent, Id.WideBuffer),
      )
      await shows(TINY)
    })

    const lost = () => child.drawUnbound(BIGGER_FRAME, setScale(Id.Child, 2))
    const earlier = [
      { name: 'an SHM frame', requests: draw(Id.Child, Id.SmallBuffer), releases: 1 },
      { name: 'an unmap', requests: unmap(Id.Child), releases: 0 },
    ]
    test.each(earlier)('takes along $name from before', async ({ requests, releases }) => {
      await page().send(requests, lost(), commit(Id.Parent))
      await shows(TINY)
      expect(page().releases(Id.SmallBuffer)).toBe(releases)
    })

    test('counts for the window geometry at the size that the client gave it', async () => {
      const geometry = { x: 0, y: 0, width: WIDE + 2, height: WIDE }
      await page().send(
        place(Id.ChildSub, 10, 0),
        draw(Id.Child, Id.SmallBuffer),
        child.drawUnbound(WIDE, setScale(Id.Child, 2)),
        setGeometry(Id.ParentXdg, geometry),
        commit(Id.Parent),
      )
      await page().until(
        () => page().window(Id.Parent)?.width !== WIDE,
        () => 'the window geometry',
      )
      expect(page().window(Id.Parent)).toEqual(geometry)
    })

    test('does not take along an SHM frame from after', async () => {
      await page().send(lost(), draw(Id.Child, Id.SmallBuffer), commit(Id.Parent))
      await shows(SMALL, SMALL / 2)
    })
  })
})

const Outcome = {
  Shown: 'are shown',
  ShownLate: 'are shown just before their bindings end',
  Dropped: 'are dropped',
  Revoked: 'lose their bindings on the way',
  Discarded: 'lose their bindings before they are committed',
} as const
type OutcomeValue = (typeof Outcome)[keyof typeof Outcome]

const SHOWS: ReadonlySet<OutcomeValue> = new Set([Outcome.Shown, Outcome.ShownLate])
const MEDIUM = 12
const SHM_BUFFERS = new Map<number, number>([
  [TINY, Id.TinyBuffer],
  [SMALL, Id.SmallBuffer],
  [MEDIUM, 40],
  [WIDE, Id.WideBuffer],
])

interface Painted {
  readonly id: number
  /** `null` for a surface that is drawn with SHM. */
  readonly gpu: GpuPainter | null
  readonly x: number
  readonly before: number
  readonly after: number
}

describe('one update of a window and its subsurface', () => {
  const page = installPage()
  const mixes = [
    { name: 'a WebGPU window with an SHM subsurface', windowGpu: true, childGpu: false },
    { name: 'an SHM window with a WebGPU subsurface', windowGpu: false, childGpu: true },
    { name: 'a WebGPU window with a WebGPU subsurface', windowGpu: true, childGpu: true },
  ]

  async function open(windowGpu: boolean, childGpu: boolean): Promise<readonly Painted[]> {
    const gpuFor = (id: number, isUsed: boolean) => (isUsed ? new GpuPainter(page(), id) : null)
    const surfaces = [
      { id: Id.Parent, gpu: gpuFor(Id.Parent, windowGpu), x: 0, before: MEDIUM, after: WIDE },
      { id: Id.Child, gpu: gpuFor(Id.Child, childGpu), x: 10, before: TINY, after: SMALL },
    ]
    for (const { gpu } of surfaces) await gpu?.bind()
    await page().send(
      createBuffer(SHM_BUFFERS.get(MEDIUM)!, MEDIUM),
      makeSubsurface(Id.ChildSub, Id.Child, Id.Parent),
      place(Id.ChildSub, 10, 0),
    )
    await page().send(paint(surfaces, 'before'))
    await expectSizes(surfaces, () => 'before')
    return surfaces
  }

  /** The subsurface is synchronized, so its commit comes first, and waits for the window's. */
  function paint(
    surfaces: readonly Painted[],
    when: 'before' | 'after',
    outcome: OutcomeValue = Outcome.Shown,
  ): readonly Uint8Array[] {
    return surfaces.toReversed().flatMap(({ id, gpu, [when]: size }) => {
      if (!gpu) return draw(id, SHM_BUFFERS.get(size)!)
      return outcome === Outcome.Discarded ? gpu.drawUnbound(size) : gpu.draw(size)
    })
  }

  async function settle(surfaces: readonly Painted[], outcome: OutcomeValue): Promise<void> {
    const { gpu } = page()
    const painters = surfaces.flatMap((surface) => surface.gpu ?? [])
    if (outcome === Outcome.Discarded) return
    await page().until(
      () => gpu.inFlight === painters.length,
      () => `${painters.length} frames on their way`,
    )
    if (outcome === Outcome.Shown) return gpu.show()
    if (outcome === Outcome.Dropped) return gpu.drop()
    if (outcome === Outcome.ShownLate) gpu.publish()
    await page().send(painters.map((painter) => painter.unbind()))
  }

  /** Every canvas has the size of its frame, and the window is what they cover. */
  async function expectSizes(
    surfaces: readonly Painted[],
    frameOf: (surface: Painted) => 'before' | 'after',
  ): Promise<void> {
    const boxes = surfaces.map((surface) => {
      const size = surface[frameOf(surface)]
      return { box: { x: surface.x, y: 0, width: size, height: size }, frameWidth: size }
    })
    const layers = boxes.map(({ box }, index) => layer(surfaces[index]!.id, box.width, box.x))
    await page().shows({ [Id.Parent]: layers })
    await page().send()
    expect(page().boxes(Id.Parent)).toEqual(boxes)
    expect(page().window(Id.Parent)).toEqual(boxAround(boxes.map(({ box }) => box)))
  }

  test('answers no configure with a lost frame of the window, whatever its size', async () => {
    const surfaces = await open(true, false)
    const window = surfaces[0]!.gpu!
    const sizes = recordSizes(page())
    await page().maximize(true)
    await window.bind()
    page().gpu.hold = true
    await page().send(paint(surfaces, 'after'))
    await settle(surfaces, Outcome.Dropped)
    await expectSizes(surfaces, ({ gpu }) => (gpu ? 'before' : 'after'))

    page().gpu.hold = false
    await window.bind()
    await page().send(window.draw(WIDE))
    await expectSizes(surfaces, () => 'after')
    const [around, answered] = sizes()
    expect(sizes()).toHaveLength(2)
    expect(around).toMatchObject({ width: 18, height: MEDIUM })
    expect(answered).toMatchObject({ width: 18, height: WIDE })
    expect(around!.answers).toBeLessThan(answered!.answers)
  })

  for (const { name, windowGpu, childGpu } of mixes)
    for (const outcome of Object.values(Outcome))
      test(`${name}, whose WebGPU frames ${outcome}`, async () => {
        const surfaces = await open(windowGpu, childGpu)
        const frameOf = ({ gpu }: Painted) => (gpu && !SHOWS.has(outcome) ? 'before' : 'after')
        page().gpu.hold = true
        await page().send(paint(surfaces, 'after', outcome))
        await settle(surfaces, outcome)
        await expectSizes(surfaces, frameOf)
        // What the client commits next without a frame is about the one that never showed.
        await page().send(commit(Id.Child), commit(Id.Parent))
        await expectSizes(surfaces, frameOf)

        page().gpu.hold = false
        for (const { gpu } of surfaces) await gpu?.bind()
        await page().send(paint(surfaces, 'after'))
        await expectSizes(surfaces, () => 'after')
      })
})
