import { beforeEach, expect, test } from 'bun:test'
import { CommitFrame, SurfaceTrees } from '../../../src/compositor/tree/surface-tree'
import type { TreeUpdate } from '../../../src/compositor/tree/surface-tree-stage'
import { surfaceKey } from '../../../src/compositor/surface-turns'

const key = (surface: number) => surfaceKey(1, surface, 1)
const ROOT = key(10)
const CHILD = key(13)
const SIBLING = key(15)
const CONTROL = key(40)
const MAIN = {}
const SECOND = {}
const STATIONARY = {}
const CROP = { x: 2, y: 2, width: 60, height: 60 }
const SYNC = { surfaceId: 13, incarnation: 1, link: 3, x: 9, y: 38 }
const INDEPENDENT = { surfaceId: 15, incarnation: 1, link: 4, x: 37, y: 38 }
const REGION = [{ x: 1, y: 0, width: 7, height: 8 }]

let trees: SurfaceTrees<object>
const effects: string[] = []

function frame(
  surfaceId: number,
  commitSeq: number,
  fields: Partial<TreeUpdate['payload']> = {},
): TreeUpdate {
  const root = surfaceId === 10
  const dimension = root ? 64 : 8
  return {
    key: key(surfaceId),
    frame: CommitFrame.Arrived,
    payload: {
      surfaceId,
      commitSeq,
      connectionGen: 1,
      surfaceIncarnation: 1,
      unmapped: false,
      logicalWidth: dimension,
      logicalHeight: dimension,
      inputRegion: root ? null : REGION,
      windowGeometry: root ? CROP : null,
      subsurfacesBelow: [],
      subsurfacesAbove: root ? [SYNC, INDEPENDENT] : [],
      ...fields,
    },
  }
}

beforeEach(() => {
  trees = new SurfaceTrees((id) => effects.push(id))
  trees.openRoot(ROOT, MAIN)
  trees.openRoot(CONTROL, STATIONARY)
  trees.announce(CHILD)
  trees.announce(SIBLING)
  expect(
    trees
      .stage([frame(10, 1), frame(13, 1), frame(15, 1)])
      ?.prepare()
      ?.promote(),
  ).toBe(true)
  effects.length = 0
})

test('a host reservation is silent and reversible until its single publication', () => {
  expect(trees.hitTest(ROOT, 9, 39)?.key).toBe(ROOT)
  const crop = trees.windowOf(ROOT)
  const placement = trees.placementOf(CHILD)
  const cancelled = trees.prepareHost(ROOT, MAIN, SECOND)!
  expect(trees.placementOf(CHILD)).toBe(placement)
  cancelled.rollback()
  expect(cancelled.valid()).toBe(false)
  expect(cancelled.promote()).toBe(false)
  expect(trees.placementOf(CHILD)).toBe(placement)
  const move = trees.prepareHost(ROOT, MAIN, SECOND)!
  expect(
    trees
      .stage([frame(40, 1)])
      ?.prepare()
      ?.promote(),
  ).toBe(true)
  expect(move.valid()).toBe(true)
  expect(move.promote()).toBe(true)
  expect(move.promote()).toBe(false)
  move.rollback()
  expect(trees.windowOf(ROOT)).toBe(crop)
  expect(trees.fit()).toEqual([])
  expect(placement.root).toBe(MAIN)
  for (const id of [ROOT, CHILD, SIBLING]) expect(trees.placementOf(id).root).toBe(SECOND)
  expect(trees.placementOf(CONTROL).root).toBe(STATIONARY)
  expect(trees.toSurface(ROOT, CHILD, 10, 39)).toEqual({ x: 1, y: 1 })
  expect(trees.hitTest(ROOT, 10, 39)).toEqual({ key: CHILD, newestLink: SYNC.link, x: 1, y: 1 })
  expect(trees.hitTest(ROOT, 9, 39)?.key).toBe(ROOT)
  expect(effects).toEqual([])
})

test('a held parent and child rebase on the destination with a newer independent sibling', () => {
  const held = trees.stage([frame(10, 2), frame(13, 2, { inputRegion: [] })])!
  expect(
    trees
      .stage([frame(15, 2, { inputRegion: [] })])
      ?.prepare()
      ?.promote(),
  ).toBe(true)
  expect(trees.hitTest(ROOT, 38, 39)?.key).toBe(ROOT)
  expect(trees.prepareHost(ROOT, MAIN, SECOND)?.promote()).toBe(true)
  expect(trees.hitTest(ROOT, 38, 39)?.key).toBe(ROOT)
  expect(trees.hitTest(ROOT, 10, 39)?.key).toBe(CHILD)
  const next = held.prepare()!
  expect(next.fitted?.value).toBe(SECOND)
  expect(next.fitted!.window).toBe(trees.windowOf(ROOT)!)
  expect(next.shown.map(({ key }) => key)).toEqual([ROOT, CHILD, SIBLING])
  for (const layer of next.shown) expect(layer.root).toBe(SECOND)
  expect(next.promote()).toBe(true)
  expect(trees.hitTest(ROOT, 10, 39)?.key).toBe(ROOT)
  expect(trees.hitTest(ROOT, 38, 39)?.key).toBe(ROOT)
  expect(trees.stage([frame(15, 2)])).toBeNull()
  expect(trees.prepareHost(ROOT, SECOND, MAIN)?.promote()).toBe(true)
  expect(trees.placementOf(SIBLING).root).toBe(MAIN)
})

test('round trip invalidates selected content and outstanding moves even with the same host object', () => {
  const obsolete = trees.prepareHost(ROOT, MAIN, SECOND)!
  const picked = trees.stage([frame(13, 2)])!.prepare()!
  const held = trees.stage([frame(15, 2)])!
  expect(trees.prepareHost(ROOT, MAIN, SECOND)?.promote()).toBe(true)
  expect(picked.valid()).toBe(false)
  expect(trees.prepareHost(ROOT, SECOND, MAIN)?.promote()).toBe(true)
  expect(picked.promote()).toBe(false)
  expect(obsolete.promote()).toBe(false)
  expect(held.prepare()?.promote()).toBe(true)
})

test('host reuse, lost readiness and stale topology fail closed', () => {
  expect(trees.prepareHost(ROOT, SECOND, MAIN)).toBeNull()
  expect(trees.prepareHost(ROOT, MAIN, STATIONARY)).toBeNull()
  expect(trees.prepareHost(ROOT, MAIN, MAIN)).toBeNull()
  expect(trees.prepareHost(CONTROL, STATIONARY, SECOND)).toBeNull()
  const reserved = trees.prepareHost(ROOT, MAIN, SECOND)!
  expect(
    trees
      .stage([frame(15, 2)])
      ?.prepare()
      ?.promote(),
  ).toBe(true)
  expect(reserved.promote()).toBe(false)
  const held = trees.stage([frame(10, 2), frame(13, 2)])!
  expect(trees.prepareHost(ROOT, MAIN, SECOND)?.promote()).toBe(true)
  const returning = trees.prepareHost(ROOT, SECOND, MAIN)!
  trees.unlink(1, SYNC)
  expect(returning.valid()).toBe(false)
  expect(held.prepare()).toBeNull()
  const rejoin = { ...SYNC, link: 5 }
  expect(trees.stage([frame(40, 1, { subsurfacesAbove: [rejoin] })])).toBeNull()
  expect(trees.placementOf(ROOT).root).toBe(SECOND)
})

test('a host change carries hidden linked surfaces but cannot revive the retired root', () => {
  trees.clear(CHILD)
  expect(trees.prepareHost(ROOT, MAIN, SECOND)?.promote()).toBe(true)
  expect(trees.placementOf(CHILD).root).toBe(SECOND)
  expect(trees.toSurface(ROOT, CHILD, 10, 39)).toBeNull()
  const returning = trees.prepareHost(ROOT, SECOND, MAIN)!
  trees.forgetConnection(1)
  expect(returning.promote()).toBe(false)
  expect(trees.isLive(ROOT)).toBe(false)
})

test('topology restored to its earlier coordinates still invalidates a held update', () => {
  const held = trees.stage([frame(13, 2)])!
  expect(trees.prepareHost(ROOT, MAIN, SECOND)?.promote()).toBe(true)
  const out = frame(10, 2, { subsurfacesAbove: [{ ...SYNC, x: 30 }, INDEPENDENT] })
  expect(trees.stage([out])?.prepare()?.promote()).toBe(true)
  expect(
    trees
      .stage([frame(10, 3)])
      ?.prepare()
      ?.promote(),
  ).toBe(true)
  expect(held.prepare()).toBeNull()
})
