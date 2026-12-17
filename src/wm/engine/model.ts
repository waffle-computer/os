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

/** How an output presents its windows: free windows, or one app at a time on a phone. */
export const Presentation = {
  Windows: 'windows',
  /** The front window fills the app area above the home handle; the others wait behind it. */
  Single: 'single',
} as const

export type PresentationValue = (typeof Presentation)[keyof typeof Presentation]

/** How a layout presents a window's maximized or fullscreen request. */
export const WindowFill = {
  None: 'none',
  /** Fills the work area with its title bar. */
  Maximized: 'maximized',
  /** Fills the work area without decorations, above the windows it covers. */
  Fullscreen: 'fullscreen',
} as const

export type WindowFillValue = (typeof WindowFill)[keyof typeof WindowFill]

export const InteractionKind = {
  Move: 'move',
  Resize: 'resize',
  /** A phone's home handle is being dragged: the app behind the front one is drawn too. */
  Swipe: 'swipe',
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
  /**
   * The content size the client chose: the one it mapped with, or the last it picked while its
   * window floated free (0×0 for terminals). Sizes it commits to fit a layout never land here.
   */
  readonly natural: Size
  /** WM-owned requested state; clients only request transitions. */
  readonly requested: WindowStateSet
  /** A client state request awaits a configure reply. */
  readonly pendingStateReply: boolean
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
  /** The fill the layout applied: what window controls and the top bar report. */
  readonly fill: WindowFillValue
}

export interface PolicyResult {
  readonly placements: ReadonlyMap<string, Placement>
  readonly presentation: PresentationValue
  /** The area every window fills (Single only); the home handle sits right under it. */
  readonly appRect: WindowRect | null
  /** The window in front: the active tab, the centred column, the top of the stack. */
  readonly activeId: string | null
  readonly scrollLeft: number | null
  /**
   * How wide the scrolled strip is (Scrolling only): the output's width plus the furthest it
   * scrolls, so the browser can always scroll to `scrollLeft` wherever frames are drawn.
   */
  readonly stripWidth: number | null
}

export interface OutputPolicyInput {
  readonly viewport: ViewportMetrics
  readonly layout: LayoutModeValue
  readonly work: WindowRect
  /** Windows on this output in open order. */
  readonly windows: readonly WmWindow[]
  /** Keyboard focus; `null` while a layer holds it. */
  readonly focusedId: string | null
  /**
   * The most recently focused window. It stays in front and keeps the strip's scroll while a
   * layer holds keyboard focus, so opening the launcher or console panel restacks nothing.
   */
  readonly frontId: string | null
  /** Windows on this output, most recently focused first (`frontId` leads). */
  readonly recentIds: readonly string[]
  /** The overview layer is open: every window is drawn as a card. */
  readonly overview: boolean
  readonly interaction: Interaction | null
  readonly anchor: ResizeAnchor | null
}
