import type { ViewportMetrics, WindowConstraints, WindowRect } from '../contract'

export const LayoutConst = {
  MobileBreakpointPx: 720,
  /** The phone's home handle: a strip under the app that is page content, not the screen edge. */
  HomeHandlePx: 20,
  DesktopGapPx: 12,
  DesktopPaddingPx: 12,
  TitleBarHeightPx: 32,
  CascadeStepPx: 28,
  DefaultFloatWidthPx: 680,
  DefaultFloatHeightPx: 460,
  MinVisibleTitlePx: 80,
} as const

export function validateTitleBarHeight(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError('titleBarHeightPx must be a positive integer')
  }
}

export interface Point {
  readonly x: number
  readonly y: number
}

export interface Size {
  readonly width: number
  readonly height: number
}

/** The shortcut row shares the bottom edge with the safe area. Neither moves the origin. */
export function sameDesktop(a: ViewportMetrics, b: ViewportMetrics): boolean {
  return (
    sameSize(a, b) &&
    a.safeTop === b.safeTop &&
    a.safeRight === b.safeRight &&
    a.safeLeft === b.safeLeft &&
    a.scale === b.scale &&
    a.coarsePointer === b.coarsePointer
  )
}

export function sameViewport(a: ViewportMetrics, b: ViewportMetrics): boolean {
  return (
    a.safeBottom === b.safeBottom &&
    a.keyboardInsetBottom === b.keyboardInsetBottom &&
    sameDesktop(a, b)
  )
}

export function computeWorkArea(viewport: ViewportMetrics): WindowRect {
  const x = Math.max(0, Math.round(viewport.safeLeft))
  const y = Math.max(0, Math.round(viewport.safeTop))
  const width = Math.max(1, Math.round(viewport.width - viewport.safeLeft - viewport.safeRight))
  const height = Math.max(
    1,
    Math.round(
      viewport.height - viewport.safeTop - viewport.safeBottom - viewport.keyboardInsetBottom,
    ),
  )
  return { x, y, width, height }
}

/** What kind of device an output is drawn on. */
export const FormFactor = {
  Desktop: 'desktop',
  Mobile: 'mobile',
} as const

export type FormFactorValue = (typeof FormFactor)[keyof typeof FormFactor]

/** A phone: some input is a coarse pointer and the output is narrower than the breakpoint. */
export function formFactorOf(viewport: ViewportMetrics): FormFactorValue {
  const phone = viewport.coarsePointer && viewport.width < LayoutConst.MobileBreakpointPx
  return phone ? FormFactor.Mobile : FormFactor.Desktop
}

export function clampSizeToConstraints(
  width: number,
  height: number,
  constraints: WindowConstraints,
): Size {
  const minW = Math.max(1, constraints.minWidth)
  const minH = Math.max(1, constraints.minHeight)
  let nextW = Math.max(minW, Math.round(width))
  let nextH = Math.max(minH, Math.round(height))
  if (constraints.maxWidth > 0) nextW = Math.min(nextW, Math.max(minW, constraints.maxWidth))
  if (constraints.maxHeight > 0) nextH = Math.min(nextH, Math.max(minH, constraints.maxHeight))
  return { width: nextW, height: nextH }
}

/** How far `point` is from `rect`; 0 for one on it. */
export function distanceTo({ x, y, width, height }: WindowRect, point: Point): number {
  const dx = Math.max(x - point.x, point.x - x - width, 0)
  const dy = Math.max(y - point.y, point.y - y - height, 0)
  return Math.hypot(dx, dy)
}

/** The window under `point`, or the nearest one to it. `rects` has at least one. */
export function nearestTo(rects: ReadonlyMap<string, WindowRect>, point: Point): string {
  const away = (id: string) => distanceTo(rects.get(id)!, point)
  return Array.from(rects.keys()).reduce((best, id) => (away(id) < away(best) ? id : best))
}

export function sameRect(a: WindowRect, b: WindowRect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

export function sameSize(a: Size, b: Size): boolean {
  return a.width === b.width && a.height === b.height
}

export function sameConstraints(a: WindowConstraints, b: WindowConstraints): boolean {
  return (
    a.minWidth === b.minWidth &&
    a.minHeight === b.minHeight &&
    a.maxWidth === b.maxWidth &&
    a.maxHeight === b.maxHeight
  )
}
