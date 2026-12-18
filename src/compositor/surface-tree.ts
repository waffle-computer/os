import {
  hitTestSurfaces,
  IDENTITY_AFFINE,
  invertAffinePoint,
  type Affine2D,
  type HitTestableSurface,
} from '../wm'
import type { Rect, SubsurfaceLink, SubsurfaceSnapshot } from './ports'
import { connectionPrefix, surfaceKey } from './surface-turns'

/** Where a surface is on the page. */
export interface Placement<Root> {
  /** What the window or popup was opened with, `null` while no open one holds the surface. */
  readonly root: Root | null
  /** From the top left corner of the root surface. */
  readonly x: number
  readonly y: number
  /** The order in the root: the root surface has 0, and what is below it is negative. */
  readonly z: number
  readonly visible: boolean
}

/** What a commit says about its surface's place in the tree. */
export interface CommittedSurface {
  readonly connectionGen: number
  readonly logicalWidth: number
  readonly logicalHeight: number
  readonly inputRegion: readonly Rect[] | null
  readonly subsurfacesBelow: readonly SubsurfaceSnapshot[]
  readonly subsurfacesAbove: readonly SubsurfaceSnapshot[]
}

export interface SurfaceHit {
  readonly key: string
  readonly x: number
  readonly y: number
}

interface OpenRoot<Root> {
  readonly value: Root
  /** The surfaces that show, from the bottom to the top. */
  shown: readonly SurfaceNode<Root>[]
}

interface SurfaceNode<Root> extends HitTestableSurface {
  width: number
  height: number
  transform: Affine2D
  inputRegion: readonly Rect[] | null
  /** The worker told of the surface itself, so it will also tell when the surface is gone. */
  announced: boolean
  /** Has a frame to show. */
  drawn: boolean
  root: OpenRoot<Root> | null
  /** A window or popup that closed. Its commits may still arrive, and place nothing. */
  closed: boolean
  parent: SurfaceNode<Root> | null
  /** The lowest link that may still place the surface. */
  link: number
  x: number
  y: number
  below: readonly SurfaceNode<Root>[]
  above: readonly SurfaceNode<Root>[]
  placement: Placement<Root>
}

interface PlacedChild<Root> {
  readonly child: SurfaceNode<Root>
  readonly snapshot: SubsurfaceSnapshot
}

const NO_LINK = 0
const UNPLACED = { root: null, x: 0, y: 0, z: 0, visible: false } as const

function samePlacement<Root>(a: Placement<Root>, b: Placement<Root>): boolean {
  return a.root === b.root && a.x === b.x && a.y === b.y && a.z === b.z && a.visible === b.visible
}

/**
 * Which surface is whose child, at what offset, in what order, and whether it shows: one tree per
 * window or popup, of any depth. Places, hit tests and input regions all come from here.
 *
 * Surfaces exist here without a tree too. One may draw before its parent places it, or lose its
 * window and get it back, so a surface only goes when the worker says that it is gone.
 */
export class SurfaceTrees<Root> {
  readonly #nodes = new Map<string, SurfaceNode<Root>>()
  readonly #place: (key: string, placement: Placement<Root>) => void

  /** `place` hears of every placement that changed. */
  constructor(place: (key: string, placement: Placement<Root>) => void) {
    this.#place = place
  }

  /** The surface exists until `forget`. */
  announce(key: string): void {
    this.#ensure(key).announced = true
  }

  has(key: string): boolean {
    return this.#nodes.has(key)
  }

  placementOf(key: string): Placement<Root> {
    return this.#nodes.get(key)?.placement ?? UNPLACED
  }

  openRoot(key: string, value: Root): void {
    this.announce(key)
    const node = this.#ensure(key)
    node.root = { value, shown: [] }
    this.#layout(node)
  }

  /** Closes a window or popup. Its subsurfaces keep what they show for the next one. */
  closeRoot(key: string): void {
    const node = this.#nodes.get(key)
    if (!node) return
    node.root = null
    node.closed = true
    this.#dropChildren(node)
    this.#layout(node)
  }

  /** Returns whether the surface still shows anything: it may be gone, or its window closed. */
  commit(key: string, state: CommittedSurface): boolean {
    const node = this.#nodes.get(key)
    if (!node || node.closed) return false
    node.width = state.logicalWidth
    node.height = state.logicalHeight
    node.inputRegion = state.inputRegion
    const listed = state.subsurfacesBelow.length + state.subsurfacesAbove.length
    if (listed + node.below.length + node.above.length === 0) return true
    if (this.#setChildren(node, state)) this.#layout(node)
    return true
  }

  setDrawn(key: string, drawn: boolean): void {
    const node = this.#nodes.get(key)
    if (!node || node.drawn === drawn) return
    node.drawn = drawn
    this.#layout(node)
  }

  /** The surface is no subsurface any more, even if commits that name it are still to come. */
  unlink(connectionGen: number, { surfaceId, incarnation, link }: SubsurfaceLink): void {
    const key = surfaceKey(connectionGen, surfaceId, incarnation)
    this.announce(key)
    const node = this.#ensure(key)
    if (link < node.link) return
    node.link = link + 1
    this.#detach(node)
  }

  /** The surface is gone, and no commit that names it is still to come. */
  forget(key: string): void {
    const node = this.#nodes.get(key)
    if (!node) return
    this.#detach(node)
    this.#dropChildren(node)
    this.#nodes.delete(key)
  }

  forgetConnection(connectionGen: number): void {
    const prefix = connectionPrefix(connectionGen)
    for (const key of Array.from(this.#nodes.keys())) {
      if (key.startsWith(prefix)) this.#nodes.delete(key)
    }
  }

  /** The topmost surface that takes input at a point of the root. */
  hitTest(rootKey: string, x: number, y: number): SurfaceHit | null {
    const shown = this.#nodes.get(rootKey)?.root?.shown
    const hit = shown && hitTestSurfaces(shown, x, y)
    return hit ? { key: hit.id, x: hit.localX, y: hit.localY } : null
  }

  /**
   * A point of the root in the coordinates of a surface that shows in it, also outside that
   * surface.
   */
  toSurface(rootKey: string, key: string, x: number, y: number): { x: number; y: number } | null {
    const root = this.#nodes.get(rootKey)?.root
    const node = this.#nodes.get(key)
    if (!root || !node) return null
    const { placement, transform } = node
    if (!placement.visible || placement.root !== root.value) return null
    return invertAffinePoint(transform, x, y)
  }

  #ensure(key: string): SurfaceNode<Root> {
    const known = this.#nodes.get(key)
    if (known) return known
    const node: SurfaceNode<Root> = {
      id: key,
      width: 0,
      height: 0,
      transform: IDENTITY_AFFINE,
      inputRegion: null,
      announced: false,
      drawn: false,
      root: null,
      closed: false,
      parent: null,
      link: NO_LINK,
      x: 0,
      y: 0,
      below: [],
      above: [],
      placement: UNPLACED,
    }
    this.#nodes.set(key, node)
    return node
  }

  /** Returns whether anything changed. */
  #setChildren(node: SurfaceNode<Root>, state: CommittedSurface): boolean {
    const below = this.#accept(state.connectionGen, state.subsurfacesBelow)
    const above = this.#accept(state.connectionGen, state.subsurfacesAbove)
    const placed = below.concat(above)
    const inPlace = placed.every(
      ({ child, snapshot }) =>
        child.parent === node && child.x === snapshot.x && child.y === snapshot.y,
    )
    if (inPlace && sameOrder(node.below, below) && sameOrder(node.above, above)) return false
    const stays = new Set(placed.map(({ child }) => child))
    for (const child of node.below.concat(node.above)) if (!stays.has(child)) this.#detach(child)
    for (const { child, snapshot } of placed) {
      if (child.parent !== node) this.#detach(child)
      this.#nodes.set(child.id, child)
      child.parent = node
      child.link = snapshot.link
      child.x = snapshot.x
      child.y = snapshot.y
    }
    node.below = below.map(({ child }) => child)
    node.above = above.map(({ child }) => child)
    return true
  }

  /** Leaves out children that have lost this role since the commit. */
  #accept(
    connectionGen: number,
    snapshots: readonly SubsurfaceSnapshot[],
  ): readonly PlacedChild<Root>[] {
    return snapshots.flatMap((snapshot) => {
      const { surfaceId, incarnation, link } = snapshot
      const child = this.#ensure(surfaceKey(connectionGen, surfaceId, incarnation))
      return link < child.link ? [] : [{ child, snapshot }]
    })
  }

  #dropChildren(node: SurfaceNode<Root>): void {
    for (const child of node.below.concat(node.above)) this.#detach(child)
  }

  #detach(node: SurfaceNode<Root>): void {
    const { parent } = node
    if (!parent) return
    const stays = (child: SurfaceNode<Root>) => child !== node
    parent.below = parent.below.filter(stays)
    parent.above = parent.above.filter(stays)
    node.parent = null
    if (!node.announced) this.#nodes.delete(node.id)
    this.#layout(parent)
    this.#layout(node)
  }

  /** Works out every place in the tree that holds the surface. */
  #layout(node: SurfaceNode<Root>): void {
    let top = node
    while (top.parent) top = top.parent
    const spots: Spot<Root>[] = []
    collectSpots(top, 0, 0, top.root !== null, spots)
    if (top.root) top.root.shown = spots.filter((spot) => spot.visible).map((spot) => spot.node)
    const root = top.root?.value ?? null
    const zOfTop = spots.findIndex((spot) => spot.node === top)
    for (const [index, { node: moved, x, y, visible }] of spots.entries()) {
      this.#move(moved, { root, x, y, z: index - zOfTop, visible })
    }
  }

  #move(node: SurfaceNode<Root>, placement: Placement<Root>): void {
    if (samePlacement(node.placement, placement)) return
    node.placement = placement
    node.transform = { ...IDENTITY_AFFINE, e: placement.x, f: placement.y }
    this.#place(node.id, placement)
  }
}

interface Spot<Root> {
  readonly node: SurfaceNode<Root>
  readonly x: number
  readonly y: number
  readonly visible: boolean
}

/** Lists a tree from the bottom to the top. A surface and its own subsurfaces stay together. */
function collectSpots<Root>(
  node: SurfaceNode<Root>,
  x: number,
  y: number,
  parentVisible: boolean,
  out: Spot<Root>[],
): void {
  const visible = parentVisible && node.drawn
  for (const child of node.below) collectSpots(child, x + child.x, y + child.y, visible, out)
  out.push({ node, x, y, visible })
  for (const child of node.above) collectSpots(child, x + child.x, y + child.y, visible, out)
}

function sameOrder<Root>(
  current: readonly SurfaceNode<Root>[],
  next: readonly PlacedChild<Root>[],
): boolean {
  return (
    current.length === next.length && next.every(({ child }, index) => child === current[index])
  )
}
