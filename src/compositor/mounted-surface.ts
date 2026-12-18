import type { DisplayHostSurface } from '../session/wayland'
import type { Size } from '../wm'
import type { Rect } from './ports'
import type { FittedRoot, Placement } from './surface-tree'

/** A client surface on the page. */
export interface MountedSurface {
  readonly key: string
  readonly connectionGen: number
  readonly surfaceId: number
  readonly surfaceIncarnation: number
  readonly canvas: HTMLCanvasElement
  readonly displaySurface: DisplayHostSurface
  /** Set before its display surface is disposed, which cancels its presents in flight. */
  disposed: boolean
}

/**
 * Puts a surface's canvas where the tree has it. The root's canvas is in the flow of its element,
 * and the others are placed around it.
 */
export function placeCanvas(canvas: HTMLCanvasElement, placement: Placement<HTMLElement>): void {
  const { root, x, y, width, height, z, visible } = placement
  if (!root) {
    canvas.remove()
    return
  }
  const isRoot = z === 0
  canvas.className = isRoot ? 'wayland-canvas' : 'wayland-subsurface-canvas'
  canvas.style.visibility = visible ? '' : 'hidden'
  canvas.style.width = `${Math.max(1, width)}px`
  canvas.style.height = `${Math.max(1, height)}px`
  if (!isRoot) {
    canvas.style.left = `${x}px`
    canvas.style.top = `${y}px`
    canvas.style.zIndex = String(z)
  }
  if (canvas.parentElement !== root) root.append(canvas)
}

/** Shows only the part of `element`, a surface of size `surface`, that is the window. */
function cropToWindow(element: HTMLElement, surface: Size, { x, y, width, height }: Rect): void {
  const right = surface.width - x - width
  const bottom = surface.height - y - height
  const whole = x === 0 && y === 0 && right === 0 && bottom === 0
  element.style.left = `${-x}px`
  element.style.top = `${-y}px`
  element.style.clipPath = whole ? '' : `inset(${y}px ${right}px ${bottom}px ${x}px)`
}

/** Sizes the element of a window or popup, and puts the part that is its window in its corner. */
export function placeRoot({ value, surface, window }: FittedRoot<HTMLElement>): void {
  value.style.width = `${surface.width}px`
  value.style.height = `${surface.height}px`
  cropToWindow(value, surface, window)
}
