import type { Rect, SubsurfaceSnapshot } from '../ports'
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

export const StageStatus = {
  Ready: 'ready',
  Obsolete: 'obsolete',
  Invalid: 'invalid',
} as const

export type StageResult<Root> =
  | { readonly status: typeof StageStatus.Ready; readonly stage: StagedTree<Root> }
  | { readonly status: typeof StageStatus.Obsolete }
  | { readonly status: typeof StageStatus.Invalid }

export type PrepareResult<Root> =
  | { readonly status: typeof StageStatus.Ready; readonly prepared: PreparedTree<Root> }
  | { readonly status: typeof StageStatus.Obsolete }
  | { readonly status: typeof StageStatus.Invalid }

export interface StagedTree<Root> {
  readonly rootKey: string | null
  prepare(): PreparedTree<Root> | null
  prepareResult(): PrepareResult<Root>
  discard(): void
}

export interface PreparedTree<Root> extends TreeDecision {
  readonly fitted: FittedRoot<Root> | null
  /** Bottom to top, in root coordinates. The host applies the window crop once. */
  readonly shown: readonly (Placement<Root> & { readonly key: string })[]
}

export interface TreeDecision {
  valid(): boolean
  obsolete(): boolean
  promote(): boolean
  rollback(): void
}

type Nodes<Root> = Map<string, SurfaceNode<Root>>
type Fork<Root> = () => { tree: SurfaceTrees<Root>; nodes: Nodes<Root> }
export interface KeySet {
  has(key: string): boolean
}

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

const LinkCheck = {
  Valid: 'valid',
  Obsolete: 'obsolete',
  Invalid: 'invalid',
} as const

type LinkCheckValue = (typeof LinkCheck)[keyof typeof LinkCheck]

type MemberResult<Root> =
  | {
      readonly status: typeof StageStatus.Ready
      readonly rootKey: string | null
      readonly touched: Set<string>
      readonly affected: Set<SurfaceNode<Root>>
      readonly fresh: Map<string, number>
    }
  | { readonly status: typeof StageStatus.Obsolete }
  | { readonly status: typeof StageStatus.Invalid }

/** This experiment admits one level of linked children and no reparenting. */
function members<Root>(
  nodes: Nodes<Root>,
  retired: KeySet,
  updates: readonly TreeUpdate[],
): MemberResult<Root> {
  if (!updates.length || updates.length > MAX_SURFACES) return { status: StageStatus.Invalid }
  const touched = new Set<string>()
  let root: SurfaceNode<Root> | null = null
  let obsolete = false
  for (const update of updates) {
    const { key, payload } = update
    if (touched.has(key) || !validPayload(update)) return { status: StageStatus.Invalid }
    touched.add(key)
    if (retired.has(key)) {
      obsolete = true
      continue
    }
    const node = nodes.get(key)
    if (!node?.announced) return { status: StageStatus.Invalid }
    if (node.sequence !== undefined && payload.commitSeq <= node.sequence)
      return { status: StageStatus.Invalid }
    const top = node.parent ?? node
    if (node.closed || top.closed) {
      obsolete = true
      continue
    }
    if (node.parent && !top.root) return { status: StageStatus.Invalid }
    if (top.parent || (top.root && root && root !== top)) return { status: StageStatus.Invalid }
    if (top.root) root = top
    if (node !== root && (payload.subsurfacesAbove.length || payload.subsurfacesBelow.length))
      return { status: StageStatus.Invalid }
  }
  if (obsolete) return { status: StageStatus.Obsolete }
  if (!root && updates.length !== 1) return { status: StageStatus.Invalid }
  const affected = new Set<SurfaceNode<Root>>()
  const fresh = new Map<string, number>()
  if (root) {
    const rootPayload = updates.find(({ key }) => key === root.id)?.payload
    const childCheck = includeChildren(nodes, retired, root, rootPayload, affected, fresh)
    if (childCheck === LinkCheck.Invalid) return { status: StageStatus.Invalid }
    if (childCheck === LinkCheck.Obsolete) return { status: StageStatus.Obsolete }
  }
  for (const key of touched) {
    const node = nodes.get(key)!
    if (root && !affected.has(node)) return { status: StageStatus.Invalid }
    affected.add(node)
  }
  for (const node of affected) {
    if (node.closed) return { status: StageStatus.Obsolete }
    if (node !== root && (node.below.length || node.above.length))
      return { status: StageStatus.Invalid }
  }
  return { status: StageStatus.Ready, rootKey: root?.id ?? null, touched, affected, fresh }
}

function collectRootChildren<Root>(root: SurfaceNode<Root>, affected: Set<SurfaceNode<Root>>) {
  if (root.below.length + root.above.length >= MAX_SURFACES) return false
  affected.add(root)
  for (const child of root.below.concat(root.above)) affected.add(child)
  return true
}

function checkChildLink<Root>(
  nodes: Nodes<Root>,
  retired: KeySet,
  root: SurfaceNode<Root>,
  connectionGen: number,
  { surfaceId, incarnation, link, x, y }: SubsurfaceSnapshot,
  listed: Set<string>,
  links: Set<number>,
  affected: Set<SurfaceNode<Root>>,
  fresh: Map<string, number>,
): LinkCheckValue {
  if (!positive(surfaceId) || !positive(incarnation)) return LinkCheck.Invalid
  if (!coordinate(x) || !coordinate(y) || !positive(link)) return LinkCheck.Invalid
  const key = surfaceKey(connectionGen, surfaceId, incarnation)
  if (listed.has(key) || links.has(link)) return LinkCheck.Invalid
  listed.add(key)
  links.add(link)
  if (retired.has(key)) return LinkCheck.Obsolete
  const child = nodes.get(key)
  if (!child) {
    fresh.set(key, link)
    return LinkCheck.Valid
  }
  if (child.root) return LinkCheck.Invalid
  if (child.closed || link < child.link) return LinkCheck.Obsolete
  if (child.retainedRoot && child.retainedRoot !== root.id) return LinkCheck.Invalid
  if (child.parent && (child.parent !== root || child.link !== link)) return LinkCheck.Invalid
  affected.add(child)
  return LinkCheck.Valid
}

function includeChildren<Root>(
  nodes: Nodes<Root>,
  retired: KeySet,
  root: SurfaceNode<Root>,
  payload: TreePayload | undefined,
  affected: Set<SurfaceNode<Root>>,
  fresh: Map<string, number>,
): LinkCheckValue {
  if (!collectRootChildren(root, affected)) return LinkCheck.Invalid
  if (!payload) return LinkCheck.Valid
  const { connectionGen, subsurfacesAbove, subsurfacesBelow } = payload
  if (subsurfacesBelow.length + subsurfacesAbove.length >= MAX_SURFACES) return LinkCheck.Invalid
  const listed = new Set<string>()
  const links = new Set<number>()
  let obsolete = false
  for (const entry of subsurfacesBelow.concat(subsurfacesAbove)) {
    const check = checkChildLink(
      nodes,
      retired,
      root,
      connectionGen,
      entry,
      listed,
      links,
      affected,
      fresh,
    )
    if (check === LinkCheck.Invalid) return LinkCheck.Invalid
    if (check === LinkCheck.Obsolete) obsolete = true
  }
  if (affected.size + fresh.size > MAX_SURFACES) return LinkCheck.Invalid
  return obsolete ? LinkCheck.Obsolete : LinkCheck.Valid
}

/** Only updates waiting for selection can follow the root across a host change. */
const Read = {
  Selected: 'selected',
  Held: 'held',
  Sibling: 'sibling',
} as const

type ReadKind = (typeof Read)[keyof typeof Read]

/** A held parent reads sibling placement, but only its own group's content. */
function observe<Root>(
  nodes: Nodes<Root>,
  node: SurfaceNode<Root>,
  read: ReadKind,
): () => LinkCheckValue {
  const { id, parent, link, placement, transform, root, below, above } = node
  const { sequence, inputRegion, windowGeometry, drawn, outdated } = node
  return () => {
    if (nodes.get(id) !== node || node.closed || node.parent !== parent || node.link !== link)
      return LinkCheck.Obsolete
    if (node.root !== root || node.below !== below || node.above !== above)
      return LinkCheck.Obsolete
    if (read === Read.Selected && node.placement !== placement) return LinkCheck.Invalid
    if (read === Read.Sibling) {
      if (parent !== null && node.transform !== transform) return LinkCheck.Invalid
      return LinkCheck.Valid
    }
    if (node.transform !== transform) return LinkCheck.Invalid
    const sameContent =
      node.sequence === sequence &&
      node.inputRegion === inputRegion &&
      node.windowGeometry === windowGeometry &&
      node.drawn === drawn &&
      node.outdated === outdated
    return sameContent ? LinkCheck.Valid : LinkCheck.Invalid
  }
}

/** Fresh children may be announced and drawn while unplaced, until unlinked or retired. */
function checkFresh<Root>(
  nodes: Nodes<Root>,
  retired: KeySet,
  rootKey: string | null,
  key: string,
  link: number,
): LinkCheckValue {
  if (retired.has(key)) return LinkCheck.Obsolete
  const node = nodes.get(key)
  if (!node) return LinkCheck.Valid
  if (node.closed || link < node.link) return LinkCheck.Obsolete
  if (node.root || node.parent || node.below.length || node.above.length) return LinkCheck.Invalid
  if (node.retainedRoot && node.retainedRoot !== rootKey) return LinkCheck.Invalid
  return LinkCheck.Valid
}

function insideWindow(rect: Rect, window: Rect): boolean {
  return (
    rect.x >= window.x &&
    rect.y >= window.y &&
    rect.x + rect.width <= window.x + window.width &&
    rect.y + rect.height <= window.y + window.height
  )
}

function observeDeferredFresh<Root>(
  nodes: Nodes<Root>,
  retired: KeySet,
  rootKey: string | null,
  key: string,
  link: number,
  placed: SurfaceNode<Root> | undefined,
  rootNode: SurfaceNode<Root> | undefined,
  fitted: FittedRoot<Root> | null,
): () => LinkCheckValue {
  return () => {
    const base = checkFresh(nodes, retired, rootKey, key, link)
    if (base !== LinkCheck.Valid) return base
    const current = nodes.get(key)
    if (!current || !current.drawn || !placed) return LinkCheck.Valid
    const rect: Rect = {
      x: placed.x,
      y: placed.y,
      width: current.width,
      height: current.height,
    }
    if (!rectangle(rect)) return LinkCheck.Invalid
    if (
      fitted &&
      rootNode &&
      rootNode.windowGeometry === null &&
      !insideWindow(rect, fitted.window)
    )
      return LinkCheck.Invalid
    return LinkCheck.Valid
  }
}

function evaluateChecks(checks: readonly (() => LinkCheckValue)[]): LinkCheckValue {
  let obsolete = false
  for (const check of checks) {
    const status = check()
    if (status === LinkCheck.Invalid) return LinkCheck.Invalid
    if (status === LinkCheck.Obsolete) obsolete = true
  }
  return obsolete ? LinkCheck.Obsolete : LinkCheck.Valid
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

function collectShown<Root>(root: SurfaceNode<Root>): SurfaceNode<Root>[] {
  if (!root.drawn) return []
  const below = root.below.filter((child) => child.drawn)
  const above = root.above.filter((child) => child.drawn)
  return below.concat([root], above)
}

function adoptDeferredFresh<Root>(
  live: Nodes<Root>,
  nodes: Nodes<Root>,
  deferredFresh: ReadonlyMap<string, number>,
  rootKey: string | null,
): void {
  if (!deferredFresh.size) return
  const forkedRoot = rootKey === null ? undefined : nodes.get(rootKey)
  const parentVisible = Boolean(forkedRoot?.root && forkedRoot.drawn)
  let adoptedDrawn = false
  for (const key of deferredFresh.keys()) {
    const current = live.get(key)
    const next = nodes.get(key)
    if (!current || !next) continue
    next.announced = current.announced
    next.drawn = current.drawn
    next.outdated = current.outdated
    next.width = current.width
    next.height = current.height
    next.sequence = current.sequence
    next.inputRegion = current.inputRegion
    next.windowGeometry = current.windowGeometry
    next.placement = {
      ...next.placement,
      width: current.width,
      height: current.height,
      visible: parentVisible && current.drawn,
    }
    if (next.placement.visible) adoptedDrawn = true
  }
  if (adoptedDrawn && forkedRoot?.root) {
    forkedRoot.root.shown = collectShown(forkedRoot)
  }
}

function publishAll<Root>(
  live: Nodes<Root>,
  nodes: Nodes<Root>,
  deferredFresh: ReadonlyMap<string, number>,
  rootKey: string | null,
): void {
  adoptDeferredFresh(live, nodes, deferredFresh, rootKey)
  for (const next of nodes.values()) {
    if (!live.has(next.id)) live.set(next.id, next)
  }
  for (const next of nodes.values()) wire(next, live)
  for (const next of nodes.values()) {
    const current = live.get(next.id)!
    if (current === next) {
      if (next.parent) next.retainedRoot = next.parent.id
      continue
    }
    publish(current, next)
  }
}

function prepare<Root>(
  live: Nodes<Root>,
  retired: KeySet,
  affected: ReadonlySet<SurfaceNode<Root>>,
  touched: ReadonlySet<string>,
  fresh: ReadonlyMap<string, number>,
  updates: readonly TreeUpdate[],
  rootKey: string | null,
  fork: Fork<Root>,
  release: () => void,
): PreparedTree<Root> | null {
  const { tree, nodes } = fork()
  const checks: (() => LinkCheckValue)[] = []
  const deferredFresh = new Map<string, number>()
  const toCopy = new Set(affected)
  for (const node of affected) {
    if (!node.parent && !node.root && !node.drawn && !touched.has(node.id)) {
      deferredFresh.set(node.id, node.link)
      continue
    }
    checks.push(observe(live, node, Read.Selected))
  }
  for (const [key, link] of fresh) {
    const existing = live.get(key)
    if (existing) toCopy.add(existing)
    if (existing?.drawn) {
      checks.push(observe(live, existing, Read.Selected))
      continue
    }
    deferredFresh.set(key, link)
  }
  for (const node of toCopy) nodes.set(node.id, { ...node, root: node.root && { ...node.root } })
  for (const node of nodes.values()) wire(node, nodes)
  for (const { key, payload, frame } of updates) {
    if (!tree.commit(key, payload)) return null
    const { logicalWidth: width, logicalHeight: height, windowGeometry, commitSeq } = payload
    if (payload.unmapped) tree.clear(key)
    else tree.draw(key, frame, { width, height, windowGeometry })
    nodes.get(key)!.sequence = commitSeq
  }
  tree.fit()
  const rootNode = rootKey === null ? undefined : nodes.get(rootKey)
  const root = rootNode?.root
  const fitted = root && root.shown.length ? root.fitted : null
  if (fitted && !fitsBacking(fitted)) return null
  const shown = root ? root.shown.map(({ id, placement }) => ({ key: id, ...placement })) : []
  if (!shown.every(rectangle)) return null
  for (const [key, fallbackLink] of deferredFresh) {
    const placed = nodes.get(key)
    const link = placed?.parent ? placed.link : fallbackLink
    checks.push(observeDeferredFresh(live, retired, rootKey, key, link, placed, rootNode, fitted))
  }
  const decision = reserve(checks, () => publishAll(live, nodes, deferredFresh, rootKey), release)
  return { fitted, shown, ...decision }
}

function reserve(
  checks: readonly (() => LinkCheckValue)[],
  apply: () => void,
  release?: () => void,
): TreeDecision {
  let pending = true
  const status = () => (pending ? evaluateChecks(checks) : LinkCheck.Invalid)
  const settle = () => {
    if (!pending) return
    pending = false
    release?.()
  }
  return {
    valid: () => status() === LinkCheck.Valid,
    obsolete: () => status() === LinkCheck.Obsolete,
    promote() {
      if (status() !== LinkCheck.Valid) {
        if (release) settle()
        return false
      }
      settle()
      apply()
      return true
    },
    rollback() {
      settle()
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
  if (!collectRootChildren(top, affected)) return null
  const checks: (() => LinkCheckValue)[] = [
    () => (root.fitted === fitted && available(nodes, to) ? LinkCheck.Valid : LinkCheck.Invalid),
  ]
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
  retired: KeySet,
  updates: readonly TreeUpdate[],
  fork: Fork<Root>,
  trackRetirement: () => () => void,
): StageResult<Root> {
  const group = members(nodes, retired, updates)
  if (group.status !== StageStatus.Ready) return group
  if (group.rootKey !== null && updates.some(({ frame }) => frame === CommitFrame.Missing))
    return { status: StageStatus.Invalid }
  const { affected, fresh, touched, rootKey } = group
  const geometry = updates.map(snapshot)
  const checks: (() => LinkCheckValue)[] = Array.from(affected, (node) =>
    observe(nodes, node, touched.has(node.id) ? Read.Held : Read.Sibling),
  ).concat(
    Array.from(
      fresh,
      ([key, link]) =>
        () =>
          checkFresh(nodes, retired, rootKey, key, link),
    ),
  )
  const release = trackRetirement()
  let selected = false
  const prepareResult = (): PrepareResult<Root> => {
    if (selected) return { status: StageStatus.Invalid }
    selected = true
    const check = evaluateChecks(checks)
    if (check === LinkCheck.Obsolete) {
      release()
      return { status: StageStatus.Obsolete }
    }
    if (check === LinkCheck.Invalid) {
      release()
      return { status: StageStatus.Invalid }
    }
    const prepared = prepare(
      nodes,
      retired,
      affected,
      touched,
      fresh,
      geometry,
      rootKey,
      fork,
      release,
    )
    if (!prepared) {
      release()
      return { status: StageStatus.Invalid }
    }
    return { status: StageStatus.Ready, prepared }
  }
  return {
    status: StageStatus.Ready,
    stage: {
      rootKey,
      prepareResult,
      prepare() {
        const result = prepareResult()
        return result.status === StageStatus.Ready ? result.prepared : null
      },
      discard() {
        if (selected) return
        selected = true
        release()
      },
    },
  }
}
