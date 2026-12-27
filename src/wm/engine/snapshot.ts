import {
  LayoutMode,
  WindowKind,
  type LayoutModeValue,
  type WindowKindValue,
  type WindowRect,
  type WindowStateSet,
} from '../contract'
import { SplitAxis, type SerializedSplit, type SplitAxisValue } from './layout-tiling'
import { ShellMode, type ShellModeValue } from './model'
import { KEY_LENGTH_LIMIT, WORKSPACE_LIMIT } from './outputs'

export const WM_SNAPSHOT_VERSION = 2

export interface WmSnapshotWorkspace {
  readonly id: string
  /** Leaves are restore keys. */
  readonly tiling: SerializedSplit | null
}

export interface WmSnapshotOutput {
  readonly id: string
  readonly layout: LayoutModeValue
  readonly activeWorkspaceId: string
  readonly workspaces: readonly WmSnapshotWorkspace[]
}

export interface WmSnapshotWindow {
  readonly restoreKey: string
  readonly output: string
  readonly workspaceId: string
  readonly kind: WindowKindValue
  /** Floating rect, output-relative CSS px. */
  readonly rect: WindowRect | null
  readonly requested: WindowStateSet
  readonly scrollFraction: number | null
}

/** JSON-safe WM state for session restore. Restore matches windows by `restoreKey`. */
export interface WmStateSnapshot {
  readonly version: typeof WM_SNAPSHOT_VERSION
  readonly shell: ShellModeValue
  readonly outputs: readonly WmSnapshotOutput[]
  readonly windows: readonly WmSnapshotWindow[]
  /** Restore keys, most recently focused first. */
  readonly focusOrder: readonly string[]
}

const WINDOW_LIMIT = 256

const SnapshotLimit = {
  Outputs: 16,
  Windows: WINDOW_LIMIT,
  SplitDepth: 32,
  /** A full binary tree over at most `Windows` leaves. */
  SplitNodes: 2 * WINDOW_LIMIT - 1,
  Coordinate: 100_000,
  MinScrollFraction: 0.1,
  MaxScrollFraction: 1,
} as const

const SHELL_MODES: readonly string[] = Object.values(ShellMode)
const LAYOUT_MODES: readonly string[] = Object.values(LayoutMode)
const WINDOW_KINDS: readonly string[] = Object.values(WindowKind)
const SPLIT_AXES: readonly string[] = Object.values(SplitAxis)

type Fields = Readonly<Record<string, unknown>>

function fields(value: unknown): Fields | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value as Fields
}

function key(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null
  return value.length <= KEY_LENGTH_LIMIT ? value : null
}

function oneOf<T extends string>(value: unknown, domain: readonly string[]): T | null {
  return typeof value === 'string' && domain.includes(value) ? (value as T) : null
}

function finite(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return value >= min && value <= max ? value : null
}

function list(value: unknown, limit: number): readonly unknown[] {
  return Array.isArray(value) ? value.slice(0, limit) : []
}

function parseRect(value: unknown): WindowRect | null {
  const raw = fields(value)
  if (!raw) return null
  const limit = SnapshotLimit.Coordinate
  const x = finite(raw.x, -limit, limit)
  const y = finite(raw.y, -limit, limit)
  const width = finite(raw.width, 1, limit)
  const height = finite(raw.height, 1, limit)
  if (x === null || y === null || width === null || height === null) return null
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  }
}

function parseRequested(value: unknown): WindowStateSet | null {
  const raw = fields(value)
  if (!raw) return null
  const { maximized, fullscreen, minimized } = raw
  if (typeof maximized !== 'boolean' || typeof fullscreen !== 'boolean') return null
  if (typeof minimized !== 'boolean') return null
  return { maximized, fullscreen, minimized }
}

/** Shared across one output: every leaf key once, and a bounded number of nodes. */
interface SplitBudget {
  readonly leaves: Set<string>
  nodes: number
}

function parseSplitNode(
  value: unknown,
  depth: number,
  budget: SplitBudget,
): SerializedSplit | null {
  const raw = fields(value)
  budget.nodes++
  if (!raw || depth > SnapshotLimit.SplitDepth || budget.nodes > SnapshotLimit.SplitNodes) {
    return null
  }
  if ('leaf' in raw) {
    const leaf = key(raw.leaf)
    if (leaf === null || budget.leaves.has(leaf)) return null
    budget.leaves.add(leaf)
    return { leaf }
  }
  const axis = oneOf<SplitAxisValue>(raw.axis, SPLIT_AXES)
  const ratio = finite(raw.ratio, 0, 1)
  if (axis === null || ratio === null) return null
  const first = parseSplitNode(raw.first, depth + 1, budget)
  const second = first === null ? null : parseSplitNode(raw.second, depth + 1, budget)
  if (first === null || second === null) return null
  return { axis, ratio, first, second }
}

function parseWorkspace(value: unknown, budget: SplitBudget): WmSnapshotWorkspace | null {
  const raw = fields(value)
  const id = key(raw?.id)
  if (!raw || id === null) return null
  const tiling = raw.tiling === null ? null : parseSplitNode(raw.tiling, 0, budget)
  return { id, tiling }
}

function parseOutput(value: unknown): WmSnapshotOutput | null {
  const raw = fields(value)
  if (!raw) return null
  const id = key(raw.id)
  const layout = oneOf<LayoutModeValue>(raw.layout, LAYOUT_MODES)
  if (id === null || layout === null) return null
  const budget = { leaves: new Set<string>(), nodes: 0 }
  const workspaces = uniqueBy(
    list(raw.workspaces, WORKSPACE_LIMIT)
      .map((entry) => parseWorkspace(entry, budget))
      .filter(present),
    (space) => space.id,
  )
  const first = workspaces[0]
  if (!first) return null
  const selected = workspaces.find((space) => space.id === raw.activeWorkspaceId) ?? first
  return { id, layout, activeWorkspaceId: selected.id, workspaces }
}

function parseWindow(value: unknown): WmSnapshotWindow | null {
  const raw = fields(value)
  if (!raw) return null
  const restoreKey = key(raw.restoreKey)
  const output = key(raw.output)
  const workspaceId = key(raw.workspaceId)
  const kind = oneOf<WindowKindValue>(raw.kind, WINDOW_KINDS)
  const requested = parseRequested(raw.requested)
  if (restoreKey === null || output === null || workspaceId === null) return null
  if (kind === null || requested === null) return null
  const scrollFraction = finite(
    raw.scrollFraction,
    SnapshotLimit.MinScrollFraction,
    SnapshotLimit.MaxScrollFraction,
  )
  return {
    restoreKey,
    output,
    workspaceId,
    kind,
    rect: parseRect(raw.rect),
    requested,
    scrollFraction,
  }
}

function present<T>(value: T | null): value is T {
  return value !== null
}

function uniqueBy<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
  const seen = new Set<string>()
  return items.filter((item) => {
    const id = keyOf(item)
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

/**
 * Validates an untrusted snapshot. Unknown keys, invalid windows and outputs are dropped; a
 * snapshot with the wrong version or shape yields `null`. Never throws.
 */
export function parseSnapshot(input: unknown): WmStateSnapshot | null {
  const raw = fields(input)
  if (!raw || raw.version !== WM_SNAPSHOT_VERSION) return null
  const shell = oneOf<ShellModeValue>(raw.shell, SHELL_MODES)
  if (shell === null) return null
  const outputs = uniqueBy(
    list(raw.outputs, SnapshotLimit.Outputs).map(parseOutput).filter(present),
    (output) => output.id,
  )
  const spaces = new Map(
    outputs.map((output) => [output.id, new Set(output.workspaces.map((space) => space.id))]),
  )
  const windows = uniqueBy(
    list(raw.windows, SnapshotLimit.Windows)
      .map(parseWindow)
      .filter(present)
      .filter((win) => spaces.get(win.output)?.has(win.workspaceId)),
    (win) => win.restoreKey,
  )
  const focusOrder = uniqueBy(
    list(raw.focusOrder, SnapshotLimit.Windows).map(key).filter(present),
    (id) => id,
  )
  return {
    version: WM_SNAPSHOT_VERSION,
    shell,
    outputs,
    windows,
    focusOrder,
  }
}
