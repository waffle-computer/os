import {
  hitTestSurfaces,
  IDENTITY_AFFINE,
  invertAffinePoint,
  sameRect,
  type Affine2D,
  type HitTestableSurface,
  type Size,
} from '../../wm'
import { unionRect } from '../damage'
import { NO_LINK, type Rect, type SubsurfaceLink, type SubsurfaceSnapshot } from '../ports'
import {
  CommitFrame,
  prepareHost,
  StageStatus,
  stageTree,
  type CommitFrameValue,
  type StagedTree,
  type StageResult,
  type TreeDecision,
  type TreeUpdate,
} from './surface-tree-stage'
import { connectionPrefix, surfaceKey } from '../surface-turns'

export {
  CommitFrame,
  StageStatus,
  type CommitFrameValue,
  type PrepareResult,
  type PreparedTree,
  type StagedTree,
  type StageResult,
} from './surface-tree-stage'

/** Where a surface is on the page. */
export interface Placement<Root> extends Size {
  /** What the window or popup was opened with, `null` while no open one holds the surface. */
  readonly root: Root | null
  /** From the top left corner of the root surface. */
  readonly x: number
  readonly y: number
  /** The order in the root: the root surface has 0, and what is below it is negative. */
  readonly z: number
  readonly visible: boolean
}

/** A window or popup that covers something else than before. */
export interface FittedRoot<Root> {
  readonly key: string
  readonly value: Root
  /** The size of the root surface. */
  readonly surface: Size
  /** The part that is the window, from the top left corner of the root surface. */
  readonly window: Rect
  /** That begins at another point of the surface than before. */
  readonly moved: boolean
}

/** What a commit says about its surface's place in the tree. */
export interface CommittedSurface {
  readonly connectionGen: number
  readonly inputRegion: readonly Rect[] | null
  readonly subsurfacesBelow: readonly SubsurfaceSnapshot[]
  readonly subsurfacesAbove: readonly SubsurfaceSnapshot[]
}

/** What a commit says about its surface's last frame. */
export interface FrameExtent extends Size {
  /** What the client set as the window, or `null` for all that the tree covers. */
  readonly windowGeometry: Rect | null
}

export interface SurfaceHit {
  readonly key: string
  readonly newestLink: number
  readonly x: number
  readonly y: number
}

type Place<Root> = (key: string, placement: Placement<Root>, previousRoot: Root | null) => void

interface OpenRoot<Root> {
  value: Root
  /** The surfaces that show, from the bottom to the top. */
  shown: readonly SurfaceNode<Root>[]
  /** What `fit` last reported. */
  fitted: FittedRoot<Root> | null
}

export interface SurfaceNode<Root> extends HitTestableSurface {
  /** Last accepted software transaction for this surface. */
  sequence?: number
  /** Retained software content stays on a single root even across unlink. */
  retainedRoot?: string
  width: number
  height: number
  transform: Affine2D
  inputRegion: readonly Rect[] | null
  windowGeometry: Rect | null
  /** The worker told of the surface itself, so it will also tell when the surface is gone. */
  announced: boolean
  /** Has a frame to show. */
  drawn: boolean
  /** The client has drawn another since, which the page does not have. */
  outdated: boolean
  root: OpenRoot<Root> | null
  /** A window or popup that closed. Its commits may still arrive, and place nothing. */
  closed: boolean
  parent: SurfaceNode<Root> | null
  /** The lowest link that may still place the surface. */
  link: number
  /** The newest subsurface role between this node and its root. */
  newestLink: number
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

const UNPLACED = { root: null, x: 0, y: 0, width: 0, height: 0, z: 0, visible: false } as const

function samePlacement<Root>(a: Placement<Root>, b: Placement<Root>): boolean {
  return a.root === b.root && a.z === b.z && a.visible === b.visible && sameRect(a, b)
}

function sameGeometry(a: Rect | null, b: Rect | null): boolean {
  return a === b || (a !== null && b !== null && sameRect(a, b))
}

/**
 * Which surface is whose child, at what offset, of what size, in what order, and whether it shows:
 * one tree per window or popup, of any depth. Places, hit tests, input regions and the rectangle
 * of each window all come from here.
 *
 * Surfaces exist here without a tree too. One may draw before its parent places it, or lose its
 * window and get it back, so a surface only goes when the worker says that it is gone.
 */
export class SurfaceTrees<Root> {
  readonly #nodes = new Map<string, SurfaceNode<Root>>()
  readonly #retired = new Map<string, number>()
  readonly #activeScopes = new Set<number>()
  #nextScopeId = 0
  /** The roots of trees that changed since the last `fit`. */
  readonly #unfitted = new Set<SurfaceNode<Root>>()
  readonly #place: Place<Root>

  /** Each changed placement includes the old root, even for descendants of a removed link. */
  constructor(place: Place<Root>) {
    this.#place = place
  }

  /**
   * Opens a scope that tracks retired keys until the returned release callback runs.
   * When all scopes active at a key's retirement settle, that key is pruned immediately.
   */
  trackRetirement(): () => void {
    const id = ++this.#nextScopeId
    this.#activeScopes.add(id)
    let active = true
    return () => {
      if (!active) return
      active = false
      this.#activeScopes.delete(id)
      this.#pruneRetired()
    }
  }

  get retiredCount(): number {
    return this.#retired.size
  }

  /** Snapshot the dependencies now, distinguishing obsolete topology from malformed input. */
  stageResult(updates: readonly TreeUpdate[]): StageResult<Root> {
    return stageTree(
      this.#nodes,
      this.#retired,
      updates,
      () => {
        const tree = new SurfaceTrees<Root>(() => {})
        return { tree, nodes: tree.#nodes }
      },
      () => this.trackRetirement(),
    )
  }

  /** Snapshot the dependencies now. Fork the affected tree only once the update is selected. */
  stage(updates: readonly TreeUpdate[]): StagedTree<Root> | null {
    const result = this.stageResult(updates)
    return result.status === StageStatus.Ready ? result.stage : null
  }

  /** Change the host of the installed tree without reopening it or running layout. */
  prepareHost(key: string, from: Root, to: Root): TreeDecision | null {
    return prepareHost(this.#nodes, key, from, to)
  }

  /** The surface exists until `forget`. */
  announce(key: string): void {
    this.#retired.delete(key)
    this.#ensure(key).announced = true
  }

  isRetired(key: string): boolean {
    return this.#retired.has(key)
  }

  hasClosedRetainedRoot(key: string): boolean {
    const retained = this.#nodes.get(key)?.retainedRoot
    if (!retained) return false
    const root = this.#nodes.get(retained)
    return !root || root.closed
  }

  placementOf(key: string): Placement<Root> {
    return this.#nodes.get(key)?.placement ?? UNPLACED
  }

  /** Every surface currently placed inside `root` (the root surface itself and its subsurfaces). */
  keysInRoot(root: Root): string[] {
    const keys: string[] = []
    for (const node of this.#nodes.values()) {
      if (node.placement.root === root) keys.push(node.id)
    }
    return keys
  }

  openRoot(key: string, value: Root): void {
    this.announce(key)
    const node = this.#ensure(key)
    node.root = { value, shown: [], fitted: null }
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

  /** Whether the surface can still show anything. See `commit`. */
  isLive(key: string): boolean {
    const node = this.#nodes.get(key)
    return node !== undefined && !node.closed
  }

  /** Returns false for a surface that shows nothing any more: it is gone, or its window closed. */
  commit(key: string, state: CommittedSurface): boolean {
    const node = this.#nodes.get(key)
    if (!node || node.closed) return false
    node.inputRegion = state.inputRegion
    const listed = state.subsurfacesBelow.length + state.subsurfacesAbove.length
    if (listed + node.below.length + node.above.length === 0) return true
    if (this.#setChildren(node, state)) this.#layout(node)
    return true
  }

  /**
   * Gives the surface the size and the window of a commit, which go with its frame. Without the
   * frame that they are about, the surface keeps its old picture, and all that goes with that.
   */
  draw(key: string, frame: CommitFrameValue, extent: FrameExtent): void {
    const node = this.#nodes.get(key)
    if (!node) return
    if (frame !== CommitFrame.None) node.outdated = frame === CommitFrame.Missing
    if (node.outdated) return
    this.#resize(node, extent)
    if (frame === CommitFrame.Arrived) this.#setDrawn(node, true)
  }

  /** The client took the frame away. */
  clear(key: string): void {
    const node = this.#nodes.get(key)
    if (node) this.#setDrawn(node, false)
  }

  /** Whether the page lacks the last frame that the client drew. */
  isOutdated(key: string): boolean {
    return this.#nodes.get(key)?.outdated ?? false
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

  /** The surface is gone: it shows nowhere any more, and no commit that names it is to come. */
  forget(key: string): void {
    if (this.#activeScopes.size > 0) this.#retired.set(key, this.#nextScopeId)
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
    for (const key of Array.from(this.#retired.keys())) {
      if (key.startsWith(prefix)) this.#retired.delete(key)
    }
  }

  #pruneRetired(): void {
    if (this.#retired.size === 0) return
    if (this.#activeScopes.size === 0) {
      this.#retired.clear()
      return
    }
    const oldest = this.#activeScopes.values().next().value!
    for (const [key, retiredAt] of this.#retired) {
      if (retiredAt < oldest) this.#retired.delete(key)
    }
  }

  /**
   * Works out what each changed window and popup covers now. It is called once a change is
   * complete, so that none is ever fitted to a part of one.
   */
  fit(): readonly FittedRoot<Root>[] {
    if (this.#unfitted.size === 0) return []
    const changed = Array.from(this.#unfitted).flatMap((node) => fitRoot(node) ?? [])
    this.#unfitted.clear()
    return changed
  }

  /** Where a window or popup begins in its surface. */
  windowOf(rootKey: string): Rect | null {
    return this.#nodes.get(rootKey)?.root?.fitted?.window ?? null
  }

  /** Currently visible layers for an open root, bottom to top. */
  shownOf(rootKey: string): readonly (Placement<Root> & { readonly key: string })[] {
    const shown = this.#nodes.get(rootKey)?.root?.shown ?? []
    return shown.map(({ id, placement }) => ({ key: id, ...placement }))
  }

  /** The topmost surface that takes input at a point of the root. */
  hitTest(rootKey: string, x: number, y: number): SurfaceHit | null {
    const shown = this.#nodes.get(rootKey)?.root?.shown
    const hit = shown && hitTestSurfaces(shown, x, y)
    if (!hit) return null
    const { newestLink } = this.#nodes.get(hit.id)!
    return { key: hit.id, newestLink, x: hit.localX, y: hit.localY }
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
      windowGeometry: null,
      announced: false,
      drawn: false,
      outdated: false,
      root: null,
      closed: false,
      parent: null,
      link: NO_LINK,
      newestLink: NO_LINK,
      x: 0,
      y: 0,
      below: [],
      above: [],
      placement: UNPLACED,
    }
    this.#nodes.set(key, node)
    return node
  }

  #resize(node: SurfaceNode<Root>, { width, height, windowGeometry }: FrameExtent): void {
    if (!sameGeometry(node.windowGeometry, windowGeometry)) {
      node.windowGeometry = windowGeometry
      this.#unfitted.add(node)
    }
    if (node.width === width && node.height === height) return
    node.width = width
    node.height = height
    this.#unfitted.add(topOf(node))
    this.#move(node, { ...node.placement, width, height })
  }

  #setDrawn(node: SurfaceNode<Root>, drawn: boolean): void {
    if (node.drawn === drawn) return
    node.drawn = drawn
    this.#layout(node)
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
    const top = topOf(node)
    const spots: Spot<Root>[] = []
    collectSpots(top, 0, 0, top.root !== null, spots)
    if (top.root) {
      top.root.shown = spots.filter((spot) => spot.visible).map((spot) => spot.node)
      this.#unfitted.add(top)
    }
    const root = top.root?.value ?? null
    const zOfTop = spots.findIndex((spot) => spot.node === top)
    for (const [index, { node: moved, x, y, visible }] of spots.entries()) {
      const { width, height } = moved
      this.#move(moved, { root, x, y, width, height, z: index - zOfTop, visible })
    }
  }

  #move(node: SurfaceNode<Root>, placement: Placement<Root>): void {
    if (samePlacement(node.placement, placement)) return
    const previousRoot = node.placement.root
    node.placement = placement
    // A staged update observes this identity across host changes until the next layout change.
    node.transform = { ...IDENTITY_AFFINE, e: placement.x, f: placement.y }
    this.#place(node.id, placement, previousRoot)
  }
}

function topOf<Root>(node: SurfaceNode<Root>): SurfaceNode<Root> {
  let top = node
  while (top.parent) top = top.parent
  return top
}

/** Returns what a window or popup covers, if it shows and that has changed. */
function fitRoot<Root>({
  id,
  root,
  drawn,
  width,
  height,
  windowGeometry,
}: SurfaceNode<Root>): FittedRoot<Root> | null {
  if (!root || !drawn) return null
  const own: Rect = { x: 0, y: 0, width, height }
  const window =
    windowGeometry ?? root.shown.reduce((all, { placement }) => unionRect(all, placement), own)
  const before = root.fitted
  const sameSurface = before?.surface.width === width && before.surface.height === height
  if (before && sameSurface && sameRect(before.window, window)) return null
  const moved = before?.window.x !== window.x || before.window.y !== window.y
  root.fitted = { key: id, value: root.value, surface: { width, height }, window, moved }
  return root.fitted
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
  node.newestLink = node.parent ? Math.max(node.parent.newestLink, node.link) : NO_LINK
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
