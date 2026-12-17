import { intersectRect, logicalSurfaceSize } from './damage'
import type { Rect } from './ports'
import type { SurfaceState } from './surface'

/** The area a committed surface and its subsurfaces cover, or `null` without a buffer. */
function treeBounds(surface: SurfaceState): Rect | null {
  const buffer = surface.committedBuffer
  if (!buffer) return null
  const size = logicalSurfaceSize({
    width: buffer.width,
    height: buffer.height,
    scale: surface.committedScale,
    transform: surface.committedTransform,
    viewport: surface.committedViewport,
  })
  const own: Rect = { x: 0, y: 0, width: size.width, height: size.height }
  if (surface.subsurfacesBelow.length + surface.subsurfacesAbove.length === 0) return own
  let bounds = own
  for (const child of surface.subsurfacesBelow.concat(surface.subsurfacesAbove)) {
    const inner = treeBounds(child.surface)
    if (!inner) continue
    const placed = {
      x: child.x + inner.x,
      y: child.y + inner.y,
      width: inner.width,
      height: inner.height,
    }
    bounds = union(bounds, placed)
  }
  return bounds
}

function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  }
}

/**
 * The part of a surface that is the window: what the client set with `set_window_geometry`, cut
 * to what its surfaces cover, or all they cover if it set nothing. The rest is the client's own
 * shadow. `null` while the surface has no buffer.
 *
 * The cut is made anew on every commit, as smithay does. xdg-shell has it made once, when the
 * geometry is set, but then one that arrives a frame ahead of its buffer would stay too small.
 */
export function effectiveWindowGeometry(surface: SurfaceState, set: Rect | null): Rect | null {
  const bounds = treeBounds(surface)
  if (!bounds || !set) return bounds
  return intersectRect(set, bounds) ?? bounds
}
