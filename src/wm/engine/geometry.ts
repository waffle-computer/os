import type { ViewportMetrics, WindowConstraints, WindowRect } from '../contract'

export const LayoutConst = {
  MobileBreakpointPx: 720,
  MobileBarHeightPx: 44,
  DesktopGapPx: 12,
  DesktopPaddingPx: 12,
  TitleBarHeightPx: 32,
  CascadeStepPx: 28,
  DefaultFloatWidthPx: 680,
  DefaultFloatHeightPx: 460,
  MinVisibleTitlePx: 80,
} as const

export interface Size {
  readonly width: number
  readonly height: number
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

export function isMobileViewport(viewport: ViewportMetrics): boolean {
  return viewport.width < LayoutConst.MobileBreakpointPx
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

export function sameRect(a: WindowRect, b: WindowRect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

export function sameConstraints(a: WindowConstraints, b: WindowConstraints): boolean {
  return (
    a.minWidth === b.minWidth &&
    a.minHeight === b.minHeight &&
    a.maxWidth === b.maxWidth &&
    a.maxHeight === b.maxHeight
  )
}
