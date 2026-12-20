import type { Rect } from '../ports'
import type {
  CommittedSurface,
  FittedRoot,
  Placement,
  SurfaceNode,
  SurfaceTrees,
} from './surface-tree'
import { surfaceKey } from '../surface-turns'

/** What became of the frame of a commit. */
export const CommitFrame = {
  /** The page has it. */
  Arrived: 'arrived',
  /** There was none, so the commit is about the frame before. */
  None: 'none',
  /** The page does not get it. */
  Missing: 'missing',
} as const

export type CommitFrameValue = (typeof CommitFrame)[keyof typeof CommitFrame]

interface TreePayload extends CommittedSurface {
  readonly surfaceId: number
  readonly surfaceIncarnation: number
  readonly commitSeq: number
  readonly logicalWidth: number
  readonly logicalHeight: number
  readonly windowGeometry: Rect | null
  readonly unmapped: boolean
}

export interface TreeUpdate {
  readonly key: string
  readonly frame: CommitFrameValue
  readonly payload: TreePayload
}

export interface StagedTree<Root> {
  readonly rootKey: string | null
  prepare(): PreparedTree<Root> | null
}

export interface PreparedTree<Root> extends TreeDecision {
  readonly fitted: FittedRoot<Root> | null
  /** Bottom to top, in root coordinates. The host applies the window crop once. */
  readonly shown: readonly (Placement<Root> & { readonly key: string })[]
}

export interface TreeDecision {
  valid(): boolean
  promote(): boolean
  rollback(): void
}

type Nodes<Root> = Map<string, SurfaceNode<Root>>
type Fork<Root> = () => { tree: SurfaceTrees<Root>; nodes: Nodes<Root> }

// One software image owner, including retained layers outside the crop.
const MAX_SURFACES = 32
const MAX_DIMENSION = 4096
const MAX_REGIONS = 256
const MIN_COORDINATE = -0x80000000
const MAX_COORDINATE = 0x7fffffff

function positive(n: number): boolean {
  return Number.isSafeInteger(n) && n > 0
}

function coordinate(n: number): boolean {
  return Number.isInteger(n) && n >= MIN_COORDINATE && n <= MAX_COORDINATE
}

function rectangle({ x, y, width, height }: Rect): boolean {
  return (
    coordinate(x) &&
    coordinate(y) &&
    positive(width) &&
    positive(height) &&
    coordinate(x + width) &&
    coordinate(y + height)
  )
}

function validPayload({ key, payload }: TreeUpdate): boolean {
  const { connectionGen, surfaceId, surfaceIncarnation, commitSeq, inputRegion, windowGeometry } =
    payload
  if (!positive(connectionGen) || !positive(surfaceId) || !positive(surfaceIncarnation))
    return false
  if (key !== surfaceKey(connectionGen, surfaceId, surfaceIncarnation) || !positive(commitSeq))
    return false
  if (inputRegion && (inputRegion.length > MAX_REGIONS || !inputRegion.every(rectangle)))
    return false
  if (windowGeometry && !rectangle(windowGeometry)) return false
  if (payload.unmapped) return payload.logicalWidth === 0 && payload.logicalHeight === 0
  return [payload.logicalWidth, payload.logicalHeight].every(
    (n) => positive(n) && n <= MAX_DIMENSION,
  )
}

/** Keep only geometry across the hold. The display owner can transfer all pixel storage. */
function snapshot({ key, frame, payload }: TreeUpdate): TreeUpdate {
  const {
    connectionGen,
    surfaceId,
    surfaceIncarnation,
    commitSeq,
    logicalWidth,
    logicalHeight,
    unmapped,
    windowGeometry,
    inputRegion,
    subsurfacesBelow,
    subsurfacesAbove,
  } = payload
  return {
    key,
    frame,
    payload: {
      connectionGen,
      surfaceId,
      surfaceIncarnation,
      commitSeq,
      logicalWidth,
      logicalHeight,
      unmapped,
      windowGeometry: windowGeometry && { ...windowGeometry },
      inputRegion: inputRegion && inputRegion.map((rect) => ({ ...rect })),
      subsurfacesBelow: subsurfacesBelow.map((link) => ({ ...link })),
      subsurfacesAbove: subsurfacesAbove.map((link) => ({ ...link })),
    },
  }
}

/** This experiment admits one level of linked children and no reparenting. */
function members<Root>(nodes: Nodes<Root>, updates: readonly TreeUpdate[]) {
  if (!updates.length || updates.length > MAX_SURFACES) return null
  const touched = new Set<string>()
  let root: SurfaceNode<Root> | null = null
  for (const update of updates) {
    const { key, payload } = update
    const node = nodes.get(key)
    if (!node?.announced || node.closed || touched.has(key) || !validPayload(update)) return null
    if (node.sequence !== undefined && payload.commitSeq <= node.sequence) return null
    const top = node.parent ?? node
    if (node.parent && !top.root) return null
    if (top.parent || top.closed || (top.root && root && root !== top)) return null
    if (top.root) root = top
    if (node !== root && (payload.subsurfacesAbove.length || payload.subsurfacesBelow.length))
      return null
    touched.add(key)
  }
  if (!root && updates.length !== 1) return null
  const affected = new Set<SurfaceNode<Root>>()
  if (
    root &&
    !includeChildren(nodes, root, updates.find(({ key }) => key === root.id)?.payload, affected)
  )
    return null
  for (const key of touched) {
    const node = nodes.get(key)!
    if (root && !affected.has(node)) return null
    affected.add(node)
  }
  for (const node of affected) {
    if (!node.announced || node.closed) return null
    if (node !== root && (node.below.length || node.above.length)) return null
  }
  return { rootKey: root?.id ?? null, touched, affected }
}

function includeChildren<Root>(
  nodes: Nodes<Root>,
  root: SurfaceNode<Root>,
  payload: TreePayload | undefined,
  affected: Set<SurfaceNode<Root>>,
): boolean {
  if (root.below.length + root.above.length >= MAX_SURFACES) return false
  affected.add(root)
  for (const child of root.below.concat(root.above)) affected.add(child)
  if (!payload) return true
  const { connectionGen, subsurfacesAbove, subsurfacesBelow } = payload
  if (subsurfacesBelow.length + subsurfacesAbove.length >= MAX_SURFACES) return false
  const listed = new Set<string>()
  const links = new Set<number>()
  for (const { surfaceId, incarnation, link, x, y } of subsurfacesBelow.concat(subsurfacesAbove)) {
    if (!positive(surfaceId) || !positive(incarnation)) return false
    const key = surfaceKey(connectionGen, surfaceId, incarnation)
    const child = nodes.get(key)
    if (!child?.announced || child.root || child.closed || listed.has(key)) return false
    if (!coordinate(x) || !coordinate(y) || !positive(link) || link < child.link) return false
    if (links.has(link)) return false
    if (child.retainedRoot && child.retainedRoot !== root.id) return false
    if (child.parent && (child.parent !== root || child.link !== link)) return false
    listed.add(key)
    links.add(link)
    affected.add(child)
  }
  return affected.size <= MAX_SURFACES
}

/** Only updates waiting for selection can follow the root across a host change. */
const Read = {
  Selected: 'selected',
  Held: 'held',
  Sibling: 'sibling',
} as const

type ReadKind = (typeof Read)[keyof typeof Read]

/** A held parent reads sibling placement, but only its own group's content. */
function observe<Root>(nodes: Nodes<Root>, node: SurfaceNode<Root>, read: ReadKind) {
  const { id, parent, link, placement, transform, root, below, above } = node
  const { sequence, inputRegion, windowGeometry, drawn, outdated } = node
  return () => {
    if (nodes.get(id) !== node || node.closed || node.parent !== parent || node.link !== link)
      return false
    if (node.transform !== transform || node.root !== root) return false
    if (node.below !== below || node.above !== above) return false
    if (read === Read.Selected && node.placement !== placement) return false
    if (read === Read.Sibling) return true
    return (
      node.sequence === sequence &&
      node.inputRegion === inputRegion &&
      node.windowGeometry === windowGeometry &&
      node.drawn === drawn &&
      node.outdated === outdated
    )
  }
}

/** Remap the entire bounded set before running layout, then back before publication. */
function wire<Root>(node: SurfaceNode<Root>, target: Nodes<Root>): void {
  const lookup = (other: SurfaceNode<Root>) => target.get(other.id)!
  node.parent = node.parent && lookup(node.parent)
  node.above = node.above.map(lookup)
  node.below = node.below.map(lookup)
  if (node.root) node.root.shown = node.root.shown.map(lookup)
}

function sameLinks<Root>(
  current: readonly SurfaceNode<Root>[],
  next: readonly SurfaceNode<Root>[],
): boolean {
  return current.length === next.length && next.every((child, index) => child === current[index])
}

function publish<Root>(current: SurfaceNode<Root>, next: SurfaceNode<Root>): void {
  const sameRole = next.parent === current.parent && next.link === current.link
  if (
    !next.root &&
    sameRole &&
    current.sequence === next.sequence &&
    current.placement === next.placement
  )
    return
  // Keep list identity through content-only updates. Detach and reattach must invalidate a hold.
  if (sameLinks(current.below, next.below)) next.below = current.below
  if (sameLinks(current.above, next.above)) next.above = current.above
  if (next.parent) next.retainedRoot = next.parent.id
  if (current.root && next.root) next.root = Object.assign(current.root, next.root)
  Object.assign(current, next)
}

function prepare<Root>(
  live: Nodes<Root>,
  affected: ReadonlySet<SurfaceNode<Root>>,
  updates: readonly TreeUpdate[],
  rootKey: string | null,
  fork: Fork<Root>,
): PreparedTree<Root> | null {
  const { tree, nodes } = fork()
  const checks = Array.from(affected, (node) => observe(live, node, Read.Selected))
  for (const node of affected) nodes.set(node.id, { ...node, root: node.root && { ...node.root } })
  for (const node of nodes.values()) wire(node, nodes)
  for (const { key, payload, frame } of updates) {
    if (!tree.commit(key, payload)) return null
    const { logicalWidth: width, logicalHeight: height, windowGeometry, commitSeq } = payload
    if (payload.unmapped) tree.clear(key)
    else tree.draw(key, frame, { width, height, windowGeometry })
    nodes.get(key)!.sequence = commitSeq
  }
  tree.fit()
  const root = rootKey === null ? null : nodes.get(rootKey)?.root
  const fitted = root && root.shown.length ? root.fitted : null
  if (fitted && !fitsBacking(fitted)) return null
  const shown = root ? root.shown.map(({ id, placement }) => ({ key: id, ...placement })) : []
  if (!shown.every(rectangle)) return null
  for (const node of nodes.values()) wire(node, live)
  const decision = reserve(checks, () => {
    for (const next of nodes.values()) publish(live.get(next.id)!, next)
  })
  return { fitted, shown, ...decision }
}

function reserve(checks: readonly (() => boolean)[], apply: () => void): TreeDecision {
  let pending = true
  const valid = () => pending && checks.every((current) => current())
  return {
    valid,
    promote() {
      if (!valid()) return false
      pending = false
      apply()
      return true
    },
    rollback() {
      pending = false
    },
  }
}

/** A host is exclusive. Recheck before publishing in case another root claimed it. */
function available<Root>(nodes: Nodes<Root>, to: Root): boolean {
  for (const node of nodes.values()) if (node.root?.value === to) return false
  return true
}

export function prepareHost<Root>(
  nodes: Nodes<Root>,
  key: string,
  from: Root,
  to: Root,
): TreeDecision | null {
  const top = nodes.get(key)
  const root = top?.root
  const fitted = root?.fitted
  if (!top || top.parent || !top.placement.visible || !root || !fitted) return null
  if (
    root.value !== from ||
    fitted.value !== from ||
    to === null ||
    to === undefined ||
    !available(nodes, to)
  )
    return null
  const affected = new Set<SurfaceNode<Root>>()
  if (!includeChildren(nodes, top, undefined, affected)) return null
  const checks = [() => root.fitted === fitted && available(nodes, to)]
  for (const node of affected) {
    if (node.placement.root !== from || node.closed || node.outdated) return null
    if (node !== top && (node.parent !== top || node.below.length || node.above.length)) return null
    checks.push(observe(nodes, node, Read.Selected))
  }
  const next = { ...fitted, value: to }
  const placements = Array.from(affected, (node) => ({
    node,
    placement: { ...node.placement, root: to },
  }))
  return reserve(checks, () => {
    root.value = to
    root.fitted = next
    for (const { node, placement } of placements) node.placement = placement
  })
}

function fitsBacking({ window, surface }: FittedRoot<unknown>): boolean {
  return (
    window.x >= 0 &&
    window.y >= 0 &&
    window.x + window.width <= surface.width &&
    window.y + window.height <= surface.height
  )
}

export function stageTree<Root>(
  nodes: Nodes<Root>,
  updates: readonly TreeUpdate[],
  fork: Fork<Root>,
): StagedTree<Root> | null {
  const group = members(nodes, updates)
  if (!group) return null
  if (group.rootKey !== null && updates.some(({ frame }) => frame === CommitFrame.Missing))
    return null
  const { affected, touched, rootKey } = group
  const geometry = updates.map(snapshot)
  const checks = Array.from(affected, (node) =>
    observe(nodes, node, touched.has(node.id) ? Read.Held : Read.Sibling),
  )
  let selected = false
  return {
    rootKey,
    prepare() {
      if (selected || !checks.every((current) => current())) return null
      selected = true
      return prepare(nodes, affected, geometry, rootKey, fork)
    },
  }
}
