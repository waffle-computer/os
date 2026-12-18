import type { DisplayHostSurface } from '../session/wayland'
import { hitTestSurfaces, IDENTITY_AFFINE, sameRect, type Size } from '../wm'
import type { Rect } from './ports'
import type { SurfaceCommitPayload } from './worker-protocol'

/** A client surface on the page: its canvas, its size, and the part of it that is its window. */
export interface MountedSurface {
  readonly key: string
  readonly connectionGen: number
  readonly surfaceId: number
  readonly surfaceIncarnation: number
  readonly canvas: HTMLCanvasElement
  readonly displaySurface: DisplayHostSurface
  /** What its window geometry places: its window's host, its popup's canvas, or nothing. */
  readonly placed: HTMLElement | null
  /** Set before its display surface is disposed, which cancels its presents in flight. */
  disposed: boolean
  logicalWidth: number
  logicalHeight: number
  /** The part of the surface that is its window; the rest is the client's own shadow. */
  geometry: Rect
  inputRegion: readonly Rect[] | null
}

interface Point {
  readonly x: number
  readonly y: number
}

/** Shows only the part of `element`, a surface of size `surface`, that is the window. */
function cropToGeometry(element: HTMLElement, surface: Size, { x, y, width, height }: Rect): void {
  const right = surface.width - x - width
  const bottom = surface.height - y - height
  const whole = x === 0 && y === 0 && right === 0 && bottom === 0
  element.style.left = `${-x}px`
  element.style.top = `${-y}px`
  element.style.clipPath = whole ? '' : `inset(${y}px ${right}px ${bottom}px ${x}px)`
}

/**
 * Sizes a surface, and puts the part that is its window where the window belongs. Returns
 * whether that moved the surface.
 */
export function placeSurface(
  mounted: MountedSurface,
  payload: Pick<SurfaceCommitPayload, 'logicalWidth' | 'logicalHeight' | 'windowGeometry'>,
): boolean {
  const width = Math.max(1, payload.logicalWidth)
  const height = Math.max(1, payload.logicalHeight)
  const geometry = payload.windowGeometry ?? { x: 0, y: 0, width, height }
  const resized = mounted.logicalWidth !== width || mounted.logicalHeight !== height
  if (!resized && sameRect(mounted.geometry, geometry)) return false
  const moved = mounted.geometry.x !== geometry.x || mounted.geometry.y !== geometry.y
  mounted.logicalWidth = width
  mounted.logicalHeight = height
  mounted.geometry = geometry
  const { canvas, placed } = mounted
  canvas.style.width = `${width}px`
  canvas.style.height = `${height}px`
  if (!placed) return moved
  placed.style.width = `${width}px`
  placed.style.height = `${height}px`
  cropToGeometry(placed, { width, height }, geometry)
  return moved
}

/** Where the window geometry of a surface starts on the page. */
export function windowOrigin({ canvas, geometry }: MountedSurface): Point {
  const rect = canvas.getBoundingClientRect()
  return { x: rect.left + geometry.x, y: rect.top + geometry.y }
}

/** A point of the page in surface coordinates, or `null` where the surface takes no input. */
export function surfacePoint(
  mounted: MountedSurface,
  clientX: number,
  clientY: number,
): Point | null {
  const rect = mounted.canvas.getBoundingClientRect()
  const hit = hitTestSurfaces(
    [
      {
        id: mounted.key,
        width: mounted.logicalWidth,
        height: mounted.logicalHeight,
        transform: IDENTITY_AFFINE,
        inputRegion: mounted.inputRegion,
      },
    ],
    clientX - rect.left,
    clientY - rect.top,
  )
  return hit ? { x: hit.localX, y: hit.localY } : null
}
