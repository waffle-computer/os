import type {
  LayoutModeValue,
  ViewportMetrics,
  WindowConstraints,
  WindowKindValue,
  WindowRect,
} from '../contract'
import { formFactorOf, sameRect, type FormFactorValue } from './geometry'
import { titleHeight } from './layout-fill'
import type { LayerEntry } from './layers'
import {
  WindowFill,
  type Placement,
  type PolicyResult,
  type PresentationValue,
  type ShellModeValue,
  type WmWindow,
} from './model'
import { sameIds } from './order'
import type { OutputState } from './outputs'

/** What a view needs to draw one window; unchanged windows keep the same object across frames. */
export interface WindowView {
  readonly id: string
  readonly kind: WindowKindValue
  readonly output: string
  readonly workspaceId: string
  readonly minimized: boolean
  readonly label: string
  readonly appId: string
  readonly rect: WindowRect
  /** Frame size limits, including the title bar, for drop previews. */
  readonly constraints: WindowConstraints
  readonly zIndex: number
  readonly visible: boolean
  readonly focused: boolean
  readonly borderless: boolean
  /** Space above the client, including the separator. Zero hides the title. */
  readonly titleBarHeightPx: number
  /**
   * The fill the layout applied, not merely requested, so restore and exit controls appear only
   * where they change something.
   */
  readonly maximized: boolean
  readonly fullscreen: boolean
  /** The user is resizing it right now. */
  readonly interacting: boolean
}

export interface WorkspaceView {
  readonly id: string
  /** Members in window order, including minimized windows. */
  readonly windowIds: readonly string[]
}

export interface OutputView {
  readonly id: string
  readonly layout: LayoutModeValue
  readonly formFactor: FormFactorValue
  /** The same object until the output changes size. */
  readonly viewport: ViewportMetrics
  readonly presentation: PresentationValue
  /** The area every window fills (Single only); the home handle sits right under it. */
  readonly appRect: WindowRect | null
  readonly activeId: string | null
  readonly scrollLeft: number | null
  /** How wide the scrolled strip is (Scrolling only). */
  readonly stripWidth: number | null
  /**
   * A filled window covers the scrolled strip: the strip holds still at `scrollLeft` until it
   * leaves, so the user cannot scroll away from it.
   */
  readonly scrollPinned: boolean
  readonly activeWorkspaceId: string
  /** Workspaces in switcher order. */
  readonly workspaces: readonly WorkspaceView[]
  /** Every live mount on this output, in workspace and window order. */
  readonly liveWindowIds: readonly string[]
  /** Unminimized windows on the selected workspace, in window order. */
  readonly windowIds: readonly string[]
  /** The same windows, most recently focused first. */
  readonly recentIds: readonly string[]
}

export interface WmFrame {
  readonly shell: ShellModeValue
  readonly focusedId: string | null
  /** Console mode with `/dev/console` in front: the UI focuses the console view. */
  readonly consoleFocused: boolean
  /**
   * The touch-key row has a terminal to type into: the front window is a terminal, or
   * `/dev/console` is in front (Console mode).
   */
  readonly keysVisible: boolean
  /** Every window, in window order. */
  readonly windows: ReadonlyMap<string, WindowView>
  readonly outputs: ReadonlyMap<string, OutputView>
  /** Open layers, bottom to top. */
  readonly layers: readonly LayerEntry[]
  readonly persistEpoch: number
}

export function windowLabel(win: Pick<WmWindow, 'title' | 'appId' | 'id'>): string {
  return win.title || win.appId || win.id
}

/** What the window is and the chrome it is drawn with. */
function sameChrome(a: WindowView, b: WindowView): boolean {
  return (
    a.kind === b.kind &&
    a.output === b.output &&
    a.workspaceId === b.workspaceId &&
    a.minimized === b.minimized &&
    a.label === b.label &&
    a.appId === b.appId &&
    a.borderless === b.borderless &&
    a.titleBarHeightPx === b.titleBarHeightPx &&
    a.maximized === b.maximized &&
    a.fullscreen === b.fullscreen
  )
}

/** Where the window is and how it is stacked. */
function samePlacement(a: WindowView, b: WindowView): boolean {
  return (
    a.constraints === b.constraints &&
    sameRect(a.rect, b.rect) &&
    a.zIndex === b.zIndex &&
    a.visible === b.visible &&
    a.focused === b.focused &&
    a.interacting === b.interacting
  )
}

function sameWindowView(a: WindowView, b: WindowView): boolean {
  return sameChrome(a, b) && samePlacement(a, b)
}

function sameOptionalRect(a: WindowRect | null, b: WindowRect | null): boolean {
  if (a === null || b === null) return a === b
  return sameRect(a, b)
}

function sameScroll(a: OutputView, b: OutputView): boolean {
  return (
    a.scrollLeft === b.scrollLeft &&
    a.stripWidth === b.stripWidth &&
    a.scrollPinned === b.scrollPinned
  )
}

function sameOutputView(a: OutputView, b: OutputView): boolean {
  if (a.workspaces !== b.workspaces || a.activeWorkspaceId !== b.activeWorkspaceId) return false
  return (
    a.layout === b.layout &&
    a.formFactor === b.formFactor &&
    a.viewport === b.viewport &&
    a.presentation === b.presentation &&
    sameOptionalRect(a.appRect, b.appRect) &&
    a.activeId === b.activeId &&
    sameScroll(a, b) &&
    sameIds(a.windowIds, b.windowIds) &&
    sameIds(a.recentIds, b.recentIds)
  )
}

export function buildWindowView(
  win: WmWindow,
  placement: Placement,
  titleBarHeightPx: number,
  focusedId: string | null,
  interactingId: string | null,
  prev: WindowView | undefined,
): WindowView {
  const next: WindowView = {
    id: win.id,
    kind: win.kind,
    output: win.output,
    workspaceId: win.workspaceId,
    minimized: win.requested.minimized,
    label: windowLabel(win),
    appId: win.appId,
    rect: placement.rect,
    constraints: win.constraints,
    zIndex: placement.zIndex,
    visible: placement.visible,
    focused: win.id === focusedId,
    borderless: placement.borderless,
    titleBarHeightPx: titleHeight(placement.rect, titleBarHeightPx),
    maximized: placement.fill === WindowFill.Maximized,
    fullscreen: placement.fill === WindowFill.Fullscreen,
    interacting: win.id === interactingId,
  }
  return prev && sameWindowView(prev, next) ? prev : next
}

function scrollPinned(result: PolicyResult): boolean {
  if (result.scrollLeft === null) return false
  for (const placement of result.placements.values()) {
    if (placement.fill !== WindowFill.None) return true
  }
  return false
}

function workspaceViews(output: OutputState, prev?: OutputView): readonly WorkspaceView[] {
  const { workspaces } = output
  const previous = prev?.workspaces
  if (
    previous?.length === workspaces.length &&
    workspaces.every(
      (space, i) => space.id === previous[i]!.id && space.windowIds === previous[i]!.windowIds,
    )
  )
    return previous
  return workspaces.map(({ id, windowIds }) => ({ id, windowIds }))
}

export function buildOutputView(
  output: OutputState,
  windowIds: readonly string[],
  result: PolicyResult,
  prev: OutputView | undefined,
): OutputView {
  const workspaces = workspaceViews(output, prev)
  const next: OutputView = {
    id: output.id,
    layout: output.layout,
    formFactor: formFactorOf(output.viewport),
    viewport: output.viewport,
    activeWorkspaceId: output.selected.id,
    workspaces,
    liveWindowIds: workspaces === prev?.workspaces ? prev.liveWindowIds : output.liveWindowIds,
    presentation: result.presentation,
    appRect: result.appRect,
    activeId: result.activeId,
    scrollLeft: result.scrollLeft,
    stripWidth: result.stripWidth,
    scrollPinned: scrollPinned(result),
    windowIds,
    recentIds: output.recent,
  }
  return prev && sameOutputView(prev, next) ? prev : next
}

function sameEntries<T>(a: ReadonlyMap<string, T>, b: ReadonlyMap<string, T>): boolean {
  if (a.size !== b.size) return false
  const left = Array.from(a)
  const right = Array.from(b)
  return left.every(([id, value], i) => right[i]![0] === id && right[i]![1] === value)
}

/** Returns `prev` when nothing a view reads has changed. */
export function shareFrame(prev: WmFrame, next: WmFrame): WmFrame {
  const same =
    prev.shell === next.shell &&
    prev.focusedId === next.focusedId &&
    prev.consoleFocused === next.consoleFocused &&
    prev.keysVisible === next.keysVisible &&
    prev.layers === next.layers &&
    prev.persistEpoch === next.persistEpoch &&
    sameEntries(prev.windows, next.windows) &&
    sameEntries(prev.outputs, next.outputs)
  return same ? prev : next
}
