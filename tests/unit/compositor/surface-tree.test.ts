import { beforeEach, describe, expect, test } from 'bun:test'
import { NO_LINK, type Rect, type SubsurfaceSnapshot } from '../../../src/compositor/ports'
import {
  CommitFrame,
  SurfaceTrees,
  type CommittedSurface,
  type FrameExtent,
  type Placement,
} from '../../../src/compositor/tree/surface-tree'
import type { Size } from '../../../src/wm'

const CONNECTION = 1
const WINDOW = 'window'
const keyOf = (surfaceId: number) => `${CONNECTION}:${surfaceId}:1`
const square = (size: number): Size => ({ width: size, height: size })

let trees: SurfaceTrees<string>
/** Every placement reported since the last call of `reported`. */
let moves: string[] = []

function describePlacement({ root, x, y, z, visible }: Placement<string>): string {
  if (root === null) return 'nowhere'
  return `${root} ${x},${y} z${z}${visible ? '' : ' hidden'}`
}

const where = (surfaceId: number) => describePlacement(trees.placementOf(keyOf(surfaceId)))
const reported = () => moves.splice(0)

const child = (surfaceId: number, link = 1, x = 0, y = 0): SubsurfaceSnapshot => ({
  surfaceId,
  incarnation: 1,
  link,
  x,
  y,
})

/** What the host does for a commit with a frame of 10 by 10. */
function show(surfaceId: number, state: Partial<CommittedSurface & FrameExtent> = {}): void {
  const { windowGeometry = null, ...surface } = state
  trees.announce(keyOf(surfaceId))
  place(surfaceId, surface)
  trees.draw(keyOf(surfaceId), CommitFrame.Arrived, { ...square(10), windowGeometry })
}

/** A commit without a frame that gives the surface another size. */
const resize = (surfaceId: number, extent: Size, windowGeometry: Rect | null = null) =>
  trees.draw(keyOf(surfaceId), CommitFrame.None, { ...extent, windowGeometry })

function place(surfaceId: number, state: Partial<CommittedSurface> = {}): boolean {
  return trees.commit(keyOf(surfaceId), {
    connectionGen: CONNECTION,
    inputRegion: null,
    subsurfacesBelow: [],
    subsurfacesAbove: [],
    ...state,
  })
}

const unlink = (surfaceId: number, link: number) =>
  trees.unlink(CONNECTION, { surfaceId, incarnation: 1, link })

beforeEach(() => {
  moves = []
  trees = new SurfaceTrees((key, placement) => {
    moves.push(`${key.split(':')[1]} ${describePlacement(placement)}`)
  })
  trees.openRoot(keyOf(1), WINDOW)
})

describe('places in a tree', () => {
  test('add up over every level, and each surface stays with its own subsurfaces', () => {
    show(4)
    show(3, { subsurfacesBelow: [child(4, 1, 1, 2)] })
    show(2)
    show(1, { subsurfacesBelow: [child(2, 1, 5, 5)], subsurfacesAbove: [child(3, 1, 10, 20)] })
    expect([1, 2, 3, 4].map(where)).toEqual([
      'window 0,0 z0',
      'window 5,5 z-1',
      'window 10,20 z2',
      'window 11,22 z1',
    ])
  })

  test('are hidden below a surface without a frame, and come back with it', () => {
    show(3)
    show(2, { subsurfacesAbove: [child(3)] })
    show(1, { subsurfacesAbove: [child(2)] })
    trees.clear(keyOf(2))
    expect([2, 3].map(where)).toEqual(['window 0,0 z1 hidden', 'window 0,0 z2 hidden'])
    show(2, { subsurfacesAbove: [child(3)] })
    expect([2, 3].map(where)).toEqual(['window 0,0 z1', 'window 0,0 z2'])
  })

  test('are reported only when they change', () => {
    show(2)
    show(3)
    show(1, { subsurfacesAbove: [child(2), child(3)] })
    reported()
    place(1, { subsurfacesAbove: [child(2), child(3)] })
    place(2)
    expect(reported()).toEqual([])
    place(1, { subsurfacesAbove: [child(2), child(3, 1, 7, 8)] })
    expect(reported()).toEqual(['3 window 7,8 z2'])
  })
})

describe('a surface that loses its role', () => {
  test('goes at once, with its own subsurfaces', () => {
    show(3)
    show(2, { subsurfacesAbove: [child(3)] })
    show(1, { subsurfacesAbove: [child(2)] })
    unlink(2, 1)
    expect([1, 2, 3].map(where)).toEqual(['window 0,0 z0', 'nowhere', 'nowhere'])
    expect(trees.hitTest(keyOf(1), 1, 1)?.key).toBe(keyOf(1))
  })

  test('is not brought back by a commit from before', () => {
    show(2)
    unlink(2, 1)
    show(1, { subsurfacesAbove: [child(2, 1)] })
    expect(where(2)).toBe('nowhere')
    place(1, { subsurfacesAbove: [child(2, 2)] })
    expect(where(2)).toBe('window 0,0 z1')
  })

  test('stays in its new window when the old window commits late', () => {
    trees.openRoot(keyOf(5), 'other')
    show(2)
    show(5, { subsurfacesAbove: [child(2, 2)] })
    show(1, { subsurfacesAbove: [child(2, 1)] })
    expect(where(2)).toBe('other 0,0 z1')
  })
})

describe('a closed window', () => {
  test('lets go of its subsurfaces, and its late commits place nothing', () => {
    show(2)
    show(1, { subsurfacesAbove: [child(2)] })
    trees.closeRoot(keyOf(1))
    expect([1, 2].map(where)).toEqual(['nowhere', 'nowhere'])
    expect(place(1, { subsurfacesAbove: [child(2)] })).toBe(false)
    expect(where(2)).toBe('nowhere')
  })

  test('gives its subsurfaces to the next window, with the frames they have', () => {
    show(2)
    show(1, { subsurfacesAbove: [child(2, 1, 3, 4)] })
    trees.closeRoot(keyOf(1))
    trees.openRoot(keyOf(6), 'next')
    show(6, { subsurfacesAbove: [child(2, 1, 3, 4)] })
    expect(where(2)).toBe('next 3,4 z1')
  })
})

describe('what is remembered', () => {
  test('is nothing of a surface that is only named and then dropped', () => {
    place(1, { subsurfacesAbove: [child(2)] })
    expect(trees.isLive(keyOf(2))).toBe(true)
    place(1)
    expect(trees.isLive(keyOf(2))).toBe(false)
  })

  test('is a surface with frames until it is gone', () => {
    show(2)
    show(1, { subsurfacesAbove: [child(2)] })
    place(1)
    expect(trees.isLive(keyOf(2))).toBe(true)
    trees.forget(keyOf(2))
    expect(trees.isLive(keyOf(2))).toBe(false)
  })

  test('is nothing of a client that disconnects', () => {
    show(2)
    trees.forgetConnection(CONNECTION)
    expect([1, 2].map((id) => trees.isLive(keyOf(id)))).toEqual([false, false])
  })

  test('does not accumulate retired keys across announce and forget churn on the default path', () => {
    for (let incarnation = 1; incarnation <= 1000; incarnation++) {
      const k = `${CONNECTION}:99:${incarnation}`
      trees.announce(k)
      trees.forget(k)
    }
    expect(trees.isLive(`${CONNECTION}:99:1000`)).toBe(false)
    expect(trees.retiredCount).toBe(0)
  })
})

describe('the rectangle of a window', () => {
  /** What `fit` reports: the window in its surface, and whether it begins somewhere else. */
  const fitted = () =>
    trees.fit().map(({ value, window, moved }) => {
      const { x, y, width, height } = window
      return `${value} ${x},${y} ${width}x${height}${moved ? ' moved' : ''}`
    })
  const onlyWindow = 'window 0,0 10x10 moved'

  beforeEach(() => {
    show(1)
    expect(fitted()).toEqual([onlyWindow])
  })

  test('is all that shows in it, at any depth and on every side', () => {
    show(3)
    show(2, { subsurfacesAbove: [child(3, 1, 0, 20)] })
    show(4)
    show(1, { subsurfacesBelow: [child(2, 1, -5, 5)], subsurfacesAbove: [child(4, 1, 12, -3)] })
    expect(fitted()).toEqual(['window -5,-3 27x38 moved'])
  })

  test('is worked out only when something in it changed', () => {
    expect(fitted()).toEqual([])
    show(2)
    expect(fitted()).toEqual([])
    show(1, { subsurfacesAbove: [child(2, 1, 2, 2)] })
    expect(fitted()).toEqual(['window 0,0 12x12'])
    show(1, { subsurfacesAbove: [child(2, 1, 2, 2)] })
    expect(fitted()).toEqual([])
    resize(2, { width: 6, height: 20 })
    expect(fitted()).toEqual(['window 0,0 10x22'])
    resize(2, { width: 4, height: 20 })
    expect(fitted()).toEqual([])
  })

  const removals: readonly (readonly [string, () => void])[] = [
    ['its subsurface is hidden', () => trees.clear(keyOf(2))],
    ['its subsurface loses its role', () => unlink(2, 1)],
    ['its subsurface is destroyed', () => trees.forget(keyOf(2))],
    ['the window leaves its subsurface out', () => void place(1)],
  ]
  for (const [what, remove] of removals) {
    test(`shrinks when ${what}`, () => {
      show(3)
      show(2, { subsurfacesAbove: [child(3, 1, 10, 10)] })
      show(1, { subsurfacesAbove: [child(2, 1, -4, 0)] })
      expect(fitted()).toEqual(['window -4,0 20x20 moved'])
      remove()
      expect(fitted()).toEqual([onlyWindow])
    })
  }

  test('follows a subsurface from one window to another', () => {
    trees.openRoot(keyOf(5), 'other')
    show(5)
    show(2)
    show(1, { subsurfacesAbove: [child(2, 1, 5, 5)] })
    expect(fitted().toSorted()).toEqual(['other 0,0 10x10 moved', 'window 0,0 15x15'])
    show(5, { subsurfacesAbove: [child(2, 2, 8, 8)] })
    expect(fitted().toSorted()).toEqual(['other 0,0 18x18', 'window 0,0 10x10'])
  })

  test('is what the client set, until it sets another', () => {
    const windowGeometry = { x: 1, y: 2, width: 8, height: 7 }
    show(1, { windowGeometry })
    expect(fitted()).toEqual(['window 1,2 8x7 moved'])
    show(2)
    show(1, { windowGeometry, subsurfacesAbove: [child(2, 1, -20, -20)] })
    unlink(2, 1)
    expect(fitted()).toEqual([])
    resize(1, square(30), windowGeometry)
    expect(trees.fit()).toMatchObject([
      { surface: { width: 30, height: 30 }, window: windowGeometry, moved: false },
    ])
  })

  test('stays as it is while the page lacks the frame that a commit is about', () => {
    const windowGeometry = { x: 1, y: 2, width: 18, height: 17 }
    trees.draw(keyOf(1), CommitFrame.Missing, { ...square(20), windowGeometry })
    resize(1, square(30), windowGeometry)
    expect(fitted()).toEqual([])
    expect(trees.isOutdated(keyOf(1))).toBe(true)
    show(1, { windowGeometry })
    expect(fitted()).toEqual(['window 1,2 18x17 moved'])
    expect(trees.isOutdated(keyOf(1))).toBe(false)
  })

  test('is not known before the window has a frame, nor after it closed', () => {
    trees.openRoot(keyOf(5), 'other')
    const windowGeometry = { x: 1, y: 1, width: 5, height: 5 }
    resize(5, square(10), windowGeometry)
    expect(fitted()).toEqual([])
    expect(trees.windowOf(keyOf(5))).toBeNull()
    show(5, { windowGeometry })
    expect(fitted()).toEqual(['other 1,1 5x5 moved'])
    trees.closeRoot(keyOf(5))
    expect(fitted()).toEqual([])
    expect(trees.windowOf(keyOf(5))).toBeNull()
  })
})

describe('a hit test', () => {
  test('finds the topmost surface that takes input there', () => {
    show(2, { inputRegion: [{ x: 0, y: 0, width: 2, height: 2 }] })
    show(1, { subsurfacesAbove: [child(2, 1, 4, 4)] })
    expect(trees.hitTest(keyOf(1), 5, 5)).toEqual({ key: keyOf(2), newestLink: 1, x: 1, y: 1 })
    expect(trees.hitTest(keyOf(1), 8, 8)).toEqual({
      key: keyOf(1),
      newestLink: NO_LINK,
      x: 8,
      y: 8,
    })
    expect(trees.hitTest(keyOf(1), 12, 12)).toBeNull()
  })

  test('names the newest link on the path, also when the parent was attached last', () => {
    show(3)
    show(2, { subsurfacesAbove: [child(3, 1)] })
    show(1, { subsurfacesAbove: [child(2, 2)] })
    const hit = () => trees.hitTest(keyOf(1), 1, 1)
    expect(hit()).toEqual({ key: keyOf(3), newestLink: 2, x: 1, y: 1 })
    unlink(3, 1)
    place(2, { subsurfacesAbove: [child(3, 3)] })
    expect(hit()).toEqual({ key: keyOf(3), newestLink: 3, x: 1, y: 1 })
  })

  test('also gives positions outside the surface that is asked for', () => {
    show(2)
    show(1, { subsurfacesAbove: [child(2, 1, 4, 4)] })
    expect(trees.toSurface(keyOf(1), keyOf(2), 1, 2)).toEqual({ x: -3, y: -2 })
  })

  test('gives no position in a surface that does not show in that window', () => {
    const inWindow = () => trees.toSurface(keyOf(1), keyOf(2), 5, 5)
    trees.openRoot(keyOf(5), 'other')
    show(5)
    show(2)
    expect(inWindow()).toBeNull()
    show(1, { subsurfacesAbove: [child(2, 1, 4, 4)] })
    expect(inWindow()).toEqual({ x: 1, y: 1 })
    trees.clear(keyOf(2))
    expect(inWindow()).toBeNull()
    show(2)
    unlink(2, 1)
    expect(inWindow()).toBeNull()
    show(5, { subsurfacesAbove: [child(2, 2, 4, 4)] })
    expect(inWindow()).toBeNull()
  })
})
