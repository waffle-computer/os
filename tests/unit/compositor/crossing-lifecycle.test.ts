import { afterEach, expect, test } from 'bun:test'
import { createHostCrossing, prepareColdHost } from '../../../src/compositor/tree/host-crossing'
import { Stationary } from '../../../src/compositor/tree/stationary'
import { SurfaceTrees, type FittedRoot } from '../../../src/compositor/tree/surface-tree'
import { surfaceKey } from '../../../src/compositor/surface-turns'
import type { SurfaceInput } from '../../../src/compositor/surface-input'
import { FakeDocument } from '../wm/fake-dom'
import { makeShmCommit } from './host-harness'
import { StationaryDisplay, type StationaryOutput } from './stationary-display'

const ROOT_KEY = surfaceKey(1, 10, 1)
const CHILD_KEY = surfaceKey(1, 13, 1)
const REUSED_KEY = surfaceKey(1, 13, 2)

const disposers: (() => void)[] = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  delete (globalThis as typeof globalThis & { __stationary?: unknown }).__stationary
})

function toFrame(payload: ReturnType<typeof makeShmCommit>) {
  if (!payload.pixels) return null
  const { bufferWidth: width, bufferHeight: height, pixels, format } = payload
  return { width, height, pixels, format }
}

function initialTree() {
  return [
    makeShmCommit(64, 64, {
      commitSeq: 1,
      subsurfacesAbove: [{ surfaceId: 13, incarnation: 1, link: 1, x: 9, y: 38 }],
    }),
    makeShmCommit(8, 8, { commitSeq: 1, surfaceId: 13 }),
  ] as const
}

function setupLifecycle() {
  const doc = new FakeDocument()
  const host = doc.createElement('div') as unknown as HTMLElement
  const trees = new SurfaceTrees<HTMLElement>(() => {})
  trees.openRoot(ROOT_KEY, host)
  const display = new StationaryDisplay()
  let activeOutput: StationaryOutput | undefined
  display.onOpen = (output) => {
    output.allowLifecycle = true
    activeOutput = output
  }
  const errors: string[] = []
  const cancelled: number[][] = []
  const stationary = new Stationary({
    trees,
    presentation: () => new AbortController().signal,
    stop: (error) => errors.push(String(error)),
    display: async () => display,
    frame: toFrame,
    mount: () => host,
    register: () => ({ current: () => true, commit: () => true, discard: () => {} }),
    applied: () => {},
    cancelled: (updates) => cancelled.push(updates.map((u) => u.surfaceId)),
    failed: (_updates, error) => errors.push(String(error)),
  })
  disposers.push(() => stationary.dispose())
  return {
    trees,
    host,
    stationary,
    errors,
    cancelled,
    output: () => activeOutput!,
  }
}

async function flushMicrotasks() {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}

test('move registration rejects destination crop or offset mismatch without retiring source', () => {
  const docA = new FakeDocument()
  const docB = new FakeDocument()
  const source = docA.createElement('div') as unknown as HTMLElement
  const target = docB.createElement('div') as unknown as HTMLElement
  const win = {
    windowId: 'wl-2',
    surfaceHost: source,
    committed: { width: 60, height: 60 },
    mapped: true,
  }
  const fit: FittedRoot<HTMLElement> = {
    key: ROOT_KEY,
    value: source,
    surface: { width: 64, height: 64 },
    window: { x: 2, y: 2, width: 60, height: 60 },
    moved: false,
  }
  prepareColdHost(fit)
  const nextFit: FittedRoot<HTMLElement> = { ...fit, value: target }
  prepareColdHost(nextFit)

  let retiredCount = 0
  let rebinds = 0
  let wmReserved = 0
  const fakeInput = {
    retire: () => {
      retiredCount++
    },
  } as unknown as SurfaceInput
  const inputs = new Map<HTMLElement, SurfaceInput>([[source, fakeInput]])
  const crossing = createHostCrossing({
    windowsBySurface: new Map([[ROOT_KEY, win]]),
    inputs,
    focusedWindow: () => null,
    focusedWindowId: () => 'wl-1',
    eligible: () => true,
    output: () => undefined,
    registered: () => 'main',
    reserveMove: () => {
      wmReserved++
      return { current: () => true, commit: () => true, discard: () => {} }
    },
    hitTest: () => null,
    rebindInput: () => {
      rebinds++
    },
  })

  target.style.left = '0px'
  expect(crossing.reserve(nextFit, source, 'desktop-2')).toBeNull()
  target.style.left = '-2px'
  target.style.clipPath = ''
  expect(crossing.reserve(nextFit, source, 'desktop-2')).toBeNull()
  expect(wmReserved).toBe(0)
  expect(retiredCount).toBe(0)
  expect(win.surfaceHost).toBe(source)

  prepareColdHost(nextFit)
  const plan = crossing.reserve(nextFit, source, 'desktop-2')
  expect(plan).not.toBeNull()
  expect(plan!.current()).toBe(true)
  target.style.top = '-1px'
  expect(plan!.current()).toBe(false)
  expect(plan!.commit()).toBe(false)
  expect(retiredCount).toBe(0)
  expect(win.surfaceHost).toBe(source)

  target.style.top = '-2px'
  expect(plan!.current()).toBe(true)
  expect(plan!.commit()).toBe(true)
  expect(retiredCount).toBe(1)
  expect(rebinds).toBe(1)
  expect(win.surfaceHost).toBe(target)
  expect(plan!.current()).toBe(true)
})

test('unlink cancels in-flight presentation, recomposes surviving layers, retains unplaced updates and rejoins', async () => {
  const h = setupLifecycle()
  await h.stationary.commit(1, initialTree())
  expect(h.output().decisions).toHaveLength(1)
  expect(h.output().decisions[0]!.map((l) => l.image.id)).toEqual([1, 2])

  h.output().pauseFrame = true
  const pendingCommit = h.stationary.commit(2, [
    makeShmCommit(64, 64, {
      commitSeq: 2,
      subsurfacesAbove: [{ surfaceId: 13, incarnation: 1, link: 1, x: 10, y: 38 }],
    }),
  ])
  await flushMicrotasks()

  h.output().pauseFrame = false
  h.trees.unlink(1, { surfaceId: 13, incarnation: 1, link: 1 })
  h.stationary.unlinked(h.host)
  await pendingCommit
  await flushMicrotasks()

  expect(h.output().decisions).toHaveLength(2)
  expect(h.output().decisions[1]!.map((l) => l.image.id)).toEqual([1])
  expect(h.stationary.find(CHILD_KEY)).toBeDefined()
  expect(h.errors).toEqual([])
  expect(h.cancelled).toEqual([[10]])

  // Roleless unlinked surface commits with frameMissing: true while unread, then showUnreadBuffer delivers pixels.
  await h.stationary.commit(3, [
    makeShmCommit(8, 8, { commitSeq: 2, surfaceId: 13, frameMissing: true, pixels: null }),
  ])
  expect(h.errors).toEqual([])
  expect(h.trees.isOutdated(CHILD_KEY)).toBe(true)
  expect(h.output().decisions).toHaveLength(2)

  // showUnreadBuffer delivers the pixels for the still-unplaced surface via output.retain().
  await h.stationary.commit(4, [makeShmCommit(8, 8, { commitSeq: 3, surfaceId: 13 })])
  expect(h.trees.isOutdated(CHILD_KEY)).toBe(false)
  expect(h.output().retainedBatches).toHaveLength(1)
  expect(h.output().retainedBatches[0]![0]!.image.id).toBe(2)
  expect(h.output().decisions).toHaveLength(2)

  await h.stationary.commit(5, [
    makeShmCommit(64, 64, {
      commitSeq: 3,
      subsurfacesAbove: [{ surfaceId: 13, incarnation: 1, link: 2, x: 12, y: 36 }],
    }),
  ])
  expect(h.output().decisions).toHaveLength(3)
  expect(h.output().decisions[2]!.map((l) => [l.image.id, l.x, l.y])).toEqual([
    [1, 0, 0],
    [2, 12, 36],
  ])
  expect(h.errors).toEqual([])
})

test('retire recomposes if visible, releases the worker image and supports ID reuse', async () => {
  const h = setupLifecycle()
  await h.stationary.commit(1, initialTree())
  expect(h.output().decisions).toHaveLength(1)

  const previousRoot = h.trees.placementOf(CHILD_KEY).root
  h.trees.forget(CHILD_KEY)
  h.stationary.retire(CHILD_KEY, previousRoot)
  await flushMicrotasks()

  expect(h.stationary.find(CHILD_KEY)).toBeUndefined()
  expect(h.output().decisions).toHaveLength(2)
  expect(h.output().decisions[1]!.map((l) => l.image.id)).toEqual([1])
  expect(h.output().retiredImages).toEqual([2])

  await h.stationary.commit(2, [
    makeShmCommit(64, 64, {
      commitSeq: 2,
      subsurfacesAbove: [{ surfaceId: 13, incarnation: 2, link: 1, x: 14, y: 30 }],
    }),
    makeShmCommit(8, 8, { commitSeq: 1, surfaceId: 13, surfaceIncarnation: 2 }),
  ])
  expect(h.stationary.find(REUSED_KEY)).toBeDefined()
  expect(h.output().decisions).toHaveLength(3)
  expect(h.output().decisions[2]!.map((l) => [l.image.id, l.x, l.y])).toEqual([
    [1, 0, 0],
    [3, 14, 30],
  ])
  expect(h.errors).toEqual([])
})

test('overlapping unlink and retire never retires an image still in the committed layout', async () => {
  const SECOND_KEY = surfaceKey(1, 15, 1)
  const h = setupLifecycle()
  await h.stationary.commit(1, [
    makeShmCommit(64, 64, {
      commitSeq: 1,
      subsurfacesAbove: [
        { surfaceId: 13, incarnation: 1, link: 1, x: 9, y: 38 },
        { surfaceId: 15, incarnation: 1, link: 2, x: 37, y: 38 },
      ],
    }),
    makeShmCommit(8, 8, { commitSeq: 1, surfaceId: 13 }),
    makeShmCommit(8, 8, { commitSeq: 1, surfaceId: 15 }),
  ])
  const output = h.output()
  let activeLayout = new Set([1, 2, 3])
  const originalPresent = output.present.bind(output)
  output.present = async (target, layers, batch) => {
    await originalPresent(target, layers, batch)
    activeLayout = new Set(layers.map((layer) => layer.image.id))
  }
  const originalRetire = output.retire.bind(output)
  output.retire = async (image) => {
    if (activeLayout.has(image.id)) throw Error('Image is unavailable or still in use')
    await originalRetire(image)
  }

  output.pauseFrame = true
  h.trees.unlink(1, { surfaceId: 13, incarnation: 1, link: 1 })
  h.stationary.unlinked(h.host)
  await flushMicrotasks()

  h.trees.forget(CHILD_KEY)
  h.stationary.retire(CHILD_KEY, null)

  output.pauseFrame = false
  h.trees.unlink(1, { surfaceId: 15, incarnation: 1, link: 2 })
  h.stationary.unlinked(h.host)
  await flushMicrotasks()

  expect(h.errors).toEqual([])
  expect(output.retiredImages).toEqual([2])
  expect(Array.from(activeLayout)).toEqual([1])
  expect(h.stationary.find(SECOND_KEY)).toBeDefined()
})
