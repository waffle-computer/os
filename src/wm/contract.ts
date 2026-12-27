export const ShellMode = {
  Console: 'console',
  Desktop: 'desktop',
} as const

export type ShellModeValue = (typeof ShellMode)[keyof typeof ShellMode]

export const WindowKind = {
  App: 'app',
  Wayland: 'wayland',
  Terminal: 'terminal',
} as const

export type WindowKindValue = (typeof WindowKind)[keyof typeof WindowKind]

export const LayoutMode = {
  Floating: 'floating',
  Scrolling: 'scrolling',
  Tiling: 'tiling',
} as const

export type LayoutModeValue = (typeof LayoutMode)[keyof typeof LayoutMode]

/** How a phone's window picker lays its cards out. */
export const CardLook = {
  /** Cards tuck away behind each other on the left. */
  Stacked: 'stacked',
  /** Every card stands apart from the next one. */
  SideBySide: 'side-by-side',
  /** Every card lies a little over the one to its left. */
  Overlap: 'overlap',
} as const

export type CardLookValue = (typeof CardLook)[keyof typeof CardLook]

export const DEFAULT_CARD_LOOK: CardLookValue = CardLook.Stacked

export const WindowStateFlag = {
  Maximized: 1,
  Fullscreen: 2,
  Resizing: 3,
  Activated: 4,
  TiledLeft: 5,
  TiledRight: 6,
  TiledTop: 7,
  TiledBottom: 8,
} as const

export type WindowStateFlagValue = (typeof WindowStateFlag)[keyof typeof WindowStateFlag]

declare const configureSerial: unique symbol

/**
 * Orders the window manager's configures. The engine mints each one, and it comes back unchanged
 * on the commits that answer it; the brand keeps any other number from taking its place.
 */
export type ConfigureSerial = number & { readonly [configureSerial]: true }

/** What a commit answers until the window manager has configured its window. */
export const NO_CONFIGURE = 0 as ConfigureSerial

/** The window states a client or the user can request, keyed like `WindowStateSet`. */
export const WindowStateKey = {
  Maximized: 'maximized',
  Fullscreen: 'fullscreen',
  Minimized: 'minimized',
} as const

export type WindowStateKeyValue = (typeof WindowStateKey)[keyof typeof WindowStateKey]

export const ResizeEdge = {
  None: 0,
  Top: 1,
  Bottom: 2,
  Left: 4,
  TopLeft: 5,
  BottomLeft: 6,
  Right: 8,
  TopRight: 9,
  BottomRight: 10,
} as const

export type ResizeEdgeValue = (typeof ResizeEdge)[keyof typeof ResizeEdge]

export interface WindowRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface WindowConstraints {
  readonly minWidth: number
  readonly minHeight: number
  readonly maxWidth: number
  readonly maxHeight: number
}

export interface WindowStateSet {
  readonly maximized: boolean
  readonly fullscreen: boolean
  readonly minimized: boolean
}

export interface ViewportMetrics {
  readonly width: number
  readonly height: number
  readonly safeTop: number
  readonly safeRight: number
  readonly safeBottom: number
  readonly safeLeft: number
  readonly keyboardInsetBottom: number
  readonly scale: number
  /** Any input is a coarse pointer (`(any-pointer: coarse)`), so the output may be a phone. */
  readonly coarsePointer: boolean
}

export const DEFAULT_CONSTRAINTS: WindowConstraints = {
  minWidth: 160,
  minHeight: 120,
  maxWidth: 0,
  maxHeight: 0,
}

export const DEFAULT_WINDOW_STATE: WindowStateSet = {
  maximized: false,
  fullscreen: false,
  minimized: false,
}

export const DEFAULT_VIEWPORT: ViewportMetrics = {
  width: 1280,
  height: 720,
  safeTop: 0,
  safeRight: 0,
  safeBottom: 0,
  safeLeft: 0,
  keyboardInsetBottom: 0,
  scale: 1,
  coarsePointer: false,
}
