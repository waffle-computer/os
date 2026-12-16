import type {
  LayoutModeValue,
  ResizeEdgeValue,
  ViewportMetrics,
  WindowConstraints,
  WindowKindValue,
  WindowRect,
  WindowStateFlagValue,
  WindowStateSet,
} from '../contract'
import type { Size } from './geometry'

export const ShellMode = {
  Console: 'console',
  Desktop: 'desktop',
} as const

export type ShellModeValue = (typeof ShellMode)[keyof typeof ShellMode]

export const MAIN_OUTPUT = 'main'

/** How an output presents its windows: free windows, or today's single window plus tab bar. */
export const Presentation = {
  Windows: 'windows',
  TabBar: 'tab-bar',
} as const

export type PresentationValue = (typeof Presentation)[keyof typeof Presentation]

export const InteractionKind = {
  Move: 'move',
  Resize: 'resize',
} as const

export type InteractionKindValue = (typeof InteractionKind)[keyof typeof InteractionKind]

export interface Interaction {
  readonly kind: InteractionKindValue
  readonly windowId: string
  readonly edge: ResizeEdgeValue
}

export interface WmWindow {
  /** Per-boot id, also the view's mount key. */
  readonly id: string
  readonly kind: WindowKindValue
  readonly output: string
  /** Stable identity across reloads, or `null` when the window has none. */
  readonly restoreKey: string | null
  readonly parentId: string | null
  readonly title: string
  readonly appId: string
  readonly constraints: WindowConstraints
  /** The last size the client actually committed (0×0 for terminals). */
  readonly committed: Size
  /** WM-owned requested state; clients only request transitions. */
  readonly requested: WindowStateSet
  /** A client state request awaits a configure reply. */
  readonly pendingStateReply: boolean
  /**
   * The console terminal: it fills the work area behind every other window until the user moves
   * it, is never raised, and drops its border while it is the only terminal beside GUI clients.
   */
  readonly backdrop: boolean
}

/**
 * Keeps the edge opposite a left/top resize fixed while a Wayland client catches up: frames are
 * positioned against it from the size the client actually committed.
 */
export interface ResizeAnchor {
  readonly windowId: string
  readonly right: number | null
  readonly bottom: number | null
  readonly ended: boolean
}

/** One window's placement as decided by an output's layout policy. */
export interface Placement {
  /** Rendered frame rect, output-relative CSS px. */
  readonly rect: WindowRect
  readonly zIndex: number
  readonly visible: boolean
  readonly borderless: boolean
  /** Client content size to configure (frame minus chrome). */
  readonly configure: Size
  readonly baseStates: readonly WindowStateFlagValue[]
}

export interface PolicyResult {
  readonly placements: ReadonlyMap<string, Placement>
  readonly presentation: PresentationValue
  readonly tabBarVisible: boolean
  readonly activeId: string | null
  readonly scrollLeft: number | null
}

export interface OutputPolicyInput {
  readonly viewport: ViewportMetrics
  readonly layout: LayoutModeValue
  readonly work: WindowRect
  /** Windows on this output in open order. */
  readonly windows: readonly WmWindow[]
  readonly focusedId: string | null
  readonly interaction: Interaction | null
  readonly anchor: ResizeAnchor | null
}
