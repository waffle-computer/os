export const WindowKind = {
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

export const WmEventKind = {
  Add: 'add',
  Change: 'change',
  Remove: 'remove',
  Focus: 'focus',
  Viewport: 'viewport',
} as const

export type WmEventKindValue = (typeof WmEventKind)[keyof typeof WmEventKind]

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

export interface WindowMount {
  readonly tagName?: string
  readonly style?: { [key: string]: string }
  remove?(): void
}

export interface WindowEntry<TMount = HTMLElement> {
  readonly id: string
  readonly kind: WindowKindValue
  readonly parentId: string | null
  readonly title: string
  readonly appId: string
  readonly constraints: WindowConstraints
  readonly preferredWidth: number
  readonly preferredHeight: number
  readonly requestedState: WindowStateSet
  readonly appliedState: WindowStateSet
  readonly focused: boolean
  readonly mount: TMount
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
}

export interface WindowPlacementReport {
  readonly id: string
  readonly rect: WindowRect
  readonly zIndex: number
  readonly visible: boolean
}

export interface WmSnapshot<TMount = HTMLElement> {
  readonly windows: readonly WindowEntry<TMount>[]
  readonly focusedId: string | null
  readonly viewport: ViewportMetrics
}

export type WmHostEvent<TMount = HTMLElement> =
  | { readonly kind: typeof WmEventKind.Add; readonly entry: WindowEntry<TMount> }
  | { readonly kind: typeof WmEventKind.Change; readonly entry: WindowEntry<TMount> }
  | { readonly kind: typeof WmEventKind.Remove; readonly id: string }
  | { readonly kind: typeof WmEventKind.Focus; readonly focusedId: string | null }
  | { readonly kind: typeof WmEventKind.Viewport; readonly viewport: ViewportMetrics }

export interface WmHost<TMount = HTMLElement> {
  snapshot(): WmSnapshot<TMount>
  subscribe(listener: (event: WmHostEvent<TMount>) => void, signal: AbortSignal): void
  configure(
    id: string,
    width: number,
    height: number,
    states: readonly WindowStateFlagValue[],
  ): void
  focus(id: string): void
  close(id: string): void
  forceQuit(id: string): void
  newTerminal(): void
  reportLayout(placements: readonly WindowPlacementReport[]): void
}

export interface WindowManagerModule<TMount = HTMLElement> {
  readonly name: LayoutModeValue
  attach(host: WmHost<TMount>, root: TMount, signal: AbortSignal): void
  beginMove?(id: string, clientX: number, clientY: number): void
  beginResize?(id: string, edge: ResizeEdgeValue, clientX: number, clientY: number): void
}

export interface WindowTreeCallbacks {
  onConfigure?(
    id: string,
    width: number,
    height: number,
    states: readonly WindowStateFlagValue[],
  ): void
  onFocusChanged?(focusedId: string | null): void
  onFocusRefreshed?(focusedId: string): void
  onCloseRequested?(id: string): void
  onForceQuitRequested?(id: string): void
  onNewTerminal?(): void
  onLayoutReported?(placements: readonly WindowPlacementReport[]): void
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
}
