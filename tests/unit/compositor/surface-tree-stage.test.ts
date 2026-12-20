import { beforeEach, expect, test } from 'bun:test'
import { CommitFrame, StageStatus, SurfaceTrees } from '../../../src/compositor/tree/surface-tree'
import type { TreeUpdate } from '../../../src/compositor/tree/surface-tree-stage'
import { surfaceKey } from '../../../src/compositor/surface-turns'

const key = (id: number) => surfaceKey(1, id, 1)
const ROOT = key(10)
const CHILD = key(13)
const SIBLING = key(15)
const CONTROL = key(40)
const CROP = { x: 2, y: 2, width: 60, height: 60 }
const LEFT = { surfaceId: 13, incarnation: 1, link: 1, x: 9, y: 38 }
const RIGHT = { surfaceId: 15, incarnation: 1, link: 2, x: 37, y: 38 }

let trees: SurfaceTrees<string>
let effects: string[]

beforeEach(() => {
  effects = []
  trees = new SurfaceTrees((id) => effects.push(id))
  trees.openRoot(ROOT, 'main')
  trees.openRoot(CONTROL, 'control')
  trees.announce(CHILD)
  trees.announce(SIBLING)
  effects = []
})

function update(
  surfaceId: number,
  commitSeq = 1,
  fields: Partial<TreeUpdate['payload']> = {},
): TreeUpdate {
  const size = surfaceId === 10 || surfaceId === 40 ? 64 : 8
  return {
    key: key(surfaceId),
    frame: CommitFrame.Arrived,
    payload: {
      connectionGen: 1,
      surfaceId,
      surfaceIncarnation: 1,
      commitSeq,
      windowGeometry: surfaceId === 10 ? CROP : null,
      logicalWidth: size,
      logicalHeight: size,
      inputRegion: null,
      unmapped: false,
      subsurfacesBelow: [],
      subsurfacesAbove: [],
      ...fields,
    },
  }
}

const parent = (sequence: number) => update(10, sequence, { subsurfacesAbove: [LEFT, RIGHT] })

function prepare(...updates: TreeUpdate[]) {
  const candidate = trees.stage(updates)?.prepare()
  if (!candidate) throw Error('Expected a live proposal')
  return candidate
}

function open() {
  expect(prepare(update(13), parent(1), update(15)).promote()).toBe(true)
}

test('cold rollback and promotion keep crop, placement, hit transforms and notifications together', () => {
  const rejected = prepare(update(10))
  expect(rejected.fitted?.window).toEqual(CROP)
  expect(trees.windowOf(ROOT)).toBeNull()
  expect(trees.hitTest(ROOT, 4, 4)).toBeNull()
  rejected.rollback()
  expect(rejected.valid()).toBe(false)
  expect(rejected.promote()).toBe(false)
  expect(trees.windowOf(ROOT)).toBeNull()
  const cold = prepare(update(10))
  expect(cold.promote()).toBe(true)
  expect(cold.promote()).toBe(false)
  expect(trees.windowOf(ROOT)).toEqual(CROP)
  expect(trees.hitTest(ROOT, 4, 4)?.key).toBe(ROOT)
  expect(trees.fit()).toEqual([])
  expect(effects).toEqual([])
})

test('first children, clipping and hit holes use one coordinate space until the host crop', () => {
  expect(prepare(update(10)).promote()).toBe(true)
  const clipped = { ...LEFT, x: -2 }
  const region = { x: 4, y: 0, width: 1, height: 8 }
  const root = update(10, 2, { subsurfacesAbove: [clipped, RIGHT] })
  const staged = trees.stage([update(13, 1, { inputRegion: [region] }), root, update(15)])!
  expect(staged.rootKey).toBe(ROOT)
  clipped.x = 35
  region.x = 0
  const group = staged.prepare()!
  expect(staged.prepare()).toBeNull()
  expect(group.fitted?.window).toEqual(CROP)
  expect(group.shown.map(({ key, x, y }) => [key, x, y])).toEqual([
    [ROOT, 0, 0],
    [CHILD, -2, 38],
    [SIBLING, 37, 38],
  ])
  expect(trees.toSurface(ROOT, CHILD, 2, 39)).toBeNull()
  expect(trees.hitTest(ROOT, 2, 39)?.key).toBe(ROOT)
  expect(group.promote()).toBe(true)
  expect(trees.hitTest(ROOT, 2, 39)).toEqual({ key: CHILD, newestLink: 1, x: 4, y: 1 })
  expect(trees.hitTest(ROOT, 3, 39)?.key).toBe(ROOT)
  expect(trees.toSurface(ROOT, CHILD, 2, 39)).toEqual({ x: 4, y: 1 })
  expect(effects).toEqual([])
})

test('rollback of a restack and move preserves the previous list, fit and hit transforms', () => {
  open()
  const crop = trees.windowOf(ROOT)
  const current = trees.placementOf(CHILD)
  const movement = prepare(
    update(10, 2, {
      subsurfacesAbove: [RIGHT, { ...LEFT, x: RIGHT.x }],
      windowGeometry: { ...CROP, x: 3 },
    }),
  )
  expect(movement.shown.map(({ key }) => key)).toEqual([ROOT, SIBLING, CHILD])
  expect(trees.hitTest(ROOT, 38, 39)?.key).toBe(SIBLING)
  movement.rollback()
  expect(trees.windowOf(ROOT)).toBe(crop)
  expect(trees.placementOf(CHILD)).toBe(current)
  expect(trees.toSurface(ROOT, CHILD, 10, 39)).toEqual({ x: 1, y: 1 })
  expect(effects).toEqual([])
})

test('an unplaced child can settle and become visible on the next parent commit', () => {
  const stage = trees.stage([update(13)])!
  expect(stage.rootKey).toBeNull()
  const unplaced = stage.prepare()!
  expect(unplaced.shown).toEqual([])
  expect(unplaced.promote()).toBe(true)
  expect(trees.placementOf(CHILD).visible).toBe(false)
  expect(prepare(update(10, 1, { subsurfacesAbove: [LEFT] })).promote()).toBe(true)
  expect(trees.hitTest(ROOT, 10, 39)?.key).toBe(CHILD)
})

test('selection preserves a newer sibling input-only commit while a group waits', () => {
  open()
  const held = trees.stage([parent(2), update(13, 2, { inputRegion: [] })])!
  const sibling = trees.stage([{ ...update(15, 2, { inputRegion: [] }), frame: CommitFrame.None }])!
  expect(sibling.rootKey).toBe(ROOT)
  expect(trees.hitTest(ROOT, 38, 39)?.key).toBe(SIBLING)
  expect(sibling.prepare()?.promote()).toBe(true)
  expect(trees.hitTest(ROOT, 38, 39)?.key).toBe(ROOT)
  const group = held.prepare()!
  expect(group.shown.map(({ key }) => key)).toEqual([ROOT, CHILD, SIBLING])
  expect(trees.hitTest(ROOT, 10, 39)?.key).toBe(CHILD)
  expect(group.promote()).toBe(true)
  expect(trees.hitTest(ROOT, 10, 39)?.key).toBe(ROOT)
  expect(trees.hitTest(ROOT, 38, 39)?.key).toBe(ROOT)
  expect(trees.stage([update(15, 2)])).toBeNull()
})

test('overlap invalidates staged content, selected content and stale sequences, leaving other roots independent', () => {
  open()
  const staged = trees.stage([update(13, 3)])!
  const selected = prepare(update(15, 2))
  expect(prepare(update(40)).promote()).toBe(true)
  expect(selected.valid()).toBe(true)
  expect(prepare(update(13, 2)).promote()).toBe(true)
  expect(staged.prepare()).toBeNull()
  expect(selected.valid()).toBe(false)
  expect(selected.promote()).toBe(false)
  expect(trees.stage([update(13)])).toBeNull()
})

test('unlink invalidates a hold, an in-flight result and later stale lists', () => {
  open()
  const held = trees.stage([parent(2)])!
  const flight = prepare(update(13, 2))
  trees.unlink(1, LEFT)
  expect(held.prepare()).toBeNull()
  expect(flight.promote()).toBe(false)
  expect(trees.stage([parent(2)])).toBeNull()
  expect(trees.stage([update(40, 1, { subsurfacesAbove: [{ ...LEFT, link: 3 }] })])).toBeNull()
  expect(trees.hitTest(ROOT, 10, 39)?.key).toBe(ROOT)
  expect(
    prepare(update(10, 2, { subsurfacesAbove: [{ ...LEFT, link: 3 }, RIGHT] })).promote(),
  ).toBe(true)
  expect(trees.hitTest(ROOT, 10, 39)?.newestLink).toBe(3)
})

test('retirement and root closure make the exact previous candidate unusable', () => {
  open()
  const flight = prepare(parent(2))
  trees.forget(CHILD)
  trees.announce(CHILD)
  expect(flight.promote()).toBe(false)
  const another = prepare(update(15, 2))
  trees.closeRoot(ROOT)
  expect(another.promote()).toBe(false)
  expect(trees.hitTest(ROOT, 38, 39)).toBeNull()
})

test('invalid membership, geometry, identity and a missing frame cannot change the tree', () => {
  open()
  expect(trees.stage([parent(2), parent(2)])).toBeNull()
  expect(trees.stage([parent(2), update(40)])).toBeNull()
  expect(
    trees.stage([update(10, 2, { subsurfacesBelow: [LEFT], subsurfacesAbove: [LEFT] })]),
  ).toBeNull()
  expect(trees.stage([update(10, 2, { subsurfacesAbove: [{ ...LEFT, x: Infinity }] })])).toBeNull()
  expect(
    trees.stage([update(10, 2, { subsurfacesAbove: [{ ...LEFT, incarnation: 0 }] })]),
  ).toBeNull()
  expect(trees.stage([update(10, 2, { surfaceIncarnation: 2 })])).toBeNull()
  expect(trees.stage([{ ...parent(2), frame: CommitFrame.Missing }])).toBeNull()
  expect(trees.stage([update(10, 2, { windowGeometry: { ...CROP, x: 5 } })])?.prepare()).toBeNull()
  expect(trees.hitTest(ROOT, 10, 39)?.key).toBe(CHILD)
  expect(effects).toEqual([])
})

test('an initial empty commit creates neither a visible root nor a fit', () => {
  const blank = update(10, 1, {
    unmapped: true,
    logicalWidth: 0,
    logicalHeight: 0,
    windowGeometry: null,
  })
  const initial = prepare({ ...blank, frame: CommitFrame.None })
  expect(initial.fitted).toBeNull()
  expect(initial.shown).toEqual([])
  expect(initial.promote()).toBe(true)
  expect(trees.windowOf(ROOT)).toBeNull()
  expect(prepare(update(10, 2)).promote()).toBe(true)
  expect(trees.windowOf(ROOT)).toEqual(CROP)
})

test('a parent-only move and restack updates the hit order without advancing child content', () => {
  open()
  const root = update(10, 2, { subsurfacesAbove: [RIGHT, { ...LEFT, x: RIGHT.x }] })
  const picked = prepare({ ...root, frame: CommitFrame.None })
  expect(trees.hitTest(ROOT, 38, 39)?.key).toBe(SIBLING)
  expect(picked.promote()).toBe(true)
  expect(trees.hitTest(ROOT, 38, 39)).toEqual({ key: CHILD, x: 1, y: 1, newestLink: 1 })
  expect(prepare(update(13, 2)).promote()).toBe(true)
})

test('duplicate link identities, overflowing coordinates and oversized groups fail closed', () => {
  open()
  const duplicate = { ...RIGHT, link: LEFT.link }
  expect(trees.stage([update(10, 2, { subsurfacesAbove: [LEFT, duplicate] })])).toBeNull()
  const overflow = { ...LEFT, x: 0x7fffffff }
  expect(trees.stage([update(10, 2, { subsurfacesAbove: [overflow] })])?.prepare()).toBeNull()
  const children = Array.from({ length: 32 }, (_, i) => {
    trees.announce(key(100 + i))
    return { ...LEFT, surfaceId: 100 + i, link: 100 + i }
  })
  expect(trees.stage([update(10, 2, { subsurfacesAbove: children })])).toBeNull()
  expect(trees.hitTest(ROOT, 10, 39)?.key).toBe(CHILD)
})

test('stageResult separates obsolete unlink, retirement and root closure from malformed input', () => {
  open()
  trees.unlink(1, LEFT)
  expect(trees.stageResult([parent(2)]).status).toBe(StageStatus.Obsolete)
  expect(
    trees.stageResult([update(10, 2, { subsurfacesAbove: [{ ...LEFT, x: Infinity }] })]).status,
  ).toBe(StageStatus.Invalid)

  const release = trees.trackRetirement()
  trees.forget(SIBLING)
  expect(trees.stageResult([update(10, 2, { subsurfacesAbove: [RIGHT] })]).status).toBe(
    StageStatus.Obsolete,
  )
  release()
  expect(trees.retiredCount).toBe(0)

  trees.closeRoot(ROOT)
  expect(trees.stageResult([update(10, 2)]).status).toBe(StageStatus.Obsolete)
})

test('prepareResult classifies fresh-child unlink and retirement as obsolete while allowing compatible unplaced draws', () => {
  open()
  const link = { surfaceId: 20, incarnation: 1, link: 5, x: 20, y: 20 }

  const forUnlink = trees.stage([update(10, 2, { subsurfacesAbove: [LEFT, RIGHT, link] })])!
  trees.unlink(1, link)
  expect(forUnlink.prepareResult().status).toBe(StageStatus.Obsolete)
  expect(trees.retiredCount).toBe(0)

  const FRESH_TWO = key(21)
  const linkTwo = { surfaceId: 21, incarnation: 1, link: 6, x: 20, y: 20 }
  const forRetire = trees.stage([update(10, 2, { subsurfacesAbove: [LEFT, RIGHT, linkTwo] })])!
  trees.forget(FRESH_TWO)
  expect(forRetire.prepareResult().status).toBe(StageStatus.Obsolete)
  expect(trees.retiredCount).toBe(0)

  const FRESH_THREE = key(22)
  const linkThree = { surfaceId: 22, incarnation: 1, link: 7, x: 20, y: 20 }
  const heldParent = trees.stage([update(10, 2, { subsurfacesAbove: [LEFT, RIGHT, linkThree] })])!
  trees.announce(FRESH_THREE)
  const childDraw = trees.stage([update(22, 1)])!
  expect(childDraw.rootKey).toBeNull()
  expect(childDraw.prepare()?.promote()).toBe(true)

  const ready = heldParent.prepareResult()
  expect(ready.status).toBe(StageStatus.Ready)
  if (ready.status === StageStatus.Ready) {
    expect(ready.prepared.shown.map(({ key: id }) => id)).toContain(FRESH_THREE)
    expect(ready.prepared.promote()).toBe(true)
  }
  expect(trees.hitTest(ROOT, 21, 21)).toEqual({ key: FRESH_THREE, newestLink: 7, x: 1, y: 1 })
  expect(trees.retiredCount).toBe(0)
})

test('a fresh undrawn child linked in a parent commit is reversible until promoted and then accepts independent draws', () => {
  open()
  const FRESH = key(20)
  const link = { surfaceId: 20, incarnation: 1, link: 5, x: 20, y: 20 }
  const rolledBack = prepare(update(10, 2, { subsurfacesAbove: [LEFT, RIGHT, link] }))
  rolledBack.rollback()
  expect(trees.isLive(FRESH)).toBe(false)

  const committed = prepare(update(10, 2, { subsurfacesAbove: [LEFT, RIGHT, link] }))
  expect(committed.promote()).toBe(true)
  expect(trees.hitTest(ROOT, 21, 21)?.key).toBe(ROOT)

  trees.announce(FRESH)
  const firstDraw = trees.stage([update(20, 1)])!
  expect(firstDraw.rootKey).toBe(ROOT)
  expect(firstDraw.prepare()?.promote()).toBe(true)
  expect(trees.hitTest(ROOT, 21, 21)).toEqual({ key: FRESH, newestLink: 5, x: 1, y: 1 })
})

test('a selected parent link stays valid and adopts a fresh child drawn unplaced before promotion', () => {
  open()
  const FRESH = key(23)
  const link = { surfaceId: 23, incarnation: 1, link: 8, x: 20, y: 20 }
  const selected = prepare(update(10, 2, { subsurfacesAbove: [LEFT, RIGHT, link] }))
  expect(selected.shown.map(({ key: id }) => id)).not.toContain(FRESH)

  trees.announce(FRESH)
  const childDraw = trees.stage([update(23, 1)])!
  expect(childDraw.rootKey).toBeNull()
  expect(childDraw.prepare()?.promote()).toBe(true)

  expect(selected.valid()).toBe(true)
  expect(selected.promote()).toBe(true)
  expect(trees.shownOf(ROOT).map(({ key: id }) => id)).toContain(FRESH)
  expect(trees.hitTest(ROOT, 21, 21)).toEqual({ key: FRESH, newestLink: 8, x: 1, y: 1 })
  expect(trees.retiredCount).toBe(0)
})

test('stationary announce, commit and forget churn releases retired bookkeeping once idle', () => {
  open()
  for (let i = 1; i <= 1000; i++) {
    const tempKey = surfaceKey(1, 50, i)
    const release = trees.trackRetirement()
    trees.announce(tempKey)
    const staged = trees.stage([
      {
        key: tempKey,
        frame: CommitFrame.Arrived,
        payload: {
          connectionGen: 1,
          surfaceId: 50,
          surfaceIncarnation: i,
          commitSeq: 1,
          windowGeometry: null,
          logicalWidth: 8,
          logicalHeight: 8,
          inputRegion: null,
          unmapped: false,
          subsurfacesBelow: [],
          subsurfacesAbove: [],
        },
      },
    ])!
    expect(staged.prepare()?.promote()).toBe(true)
    trees.forget(tempKey)
    expect(trees.retiredCount).toBe(1)
    release()
    expect(trees.retiredCount).toBe(0)
  }
  expect(trees.retiredCount).toBe(0)
})
