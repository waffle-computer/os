import { sameRect } from '../wm/engine/geometry'
import { intersectRect, logicalSurfaceSize, unionRect } from './damage'
import type { Rect } from './ports'
import { XdgSurfaceError } from './protocol/enums'
import type { SurfaceState } from './surface'
import { ProtocolError } from './wire'
import type { XdgSurfaceState } from './xdg'

/** The area that a surface and its subsurfaces cover as the client drew them, if it did. */
function treeBounds(surface: SurfaceState): Rect | null {
  const { drawnSize } = surface
  if (!drawnSize) return null
  const size = logicalSurfaceSize({
    width: drawnSize.width,
    height: drawnSize.height,
    scale: surface.committedScale,
    transform: surface.committedTransform,
    viewport: surface.committedViewport,
  })
  const own: Rect = { x: 0, y: 0, width: size.width, height: size.height }
  const { below, above } = surface.committedStack
  if (below.length + above.length === 0) return own
  let bounds = own
  for (const { sub, x, y } of below.concat(above)) {
    const inner = treeBounds(sub.surface)
    if (inner) bounds = unionRect(bounds, { ...inner, x: x + inner.x, y: y + inner.y })
  }
  return bounds
}

/**
 * Takes the window geometry that the client set, once a commit has applied to the whole tree.
 *
 * It is cut to what the client's surfaces cover at that moment, so one that comes before the first
 * frame waits for that. It then holds until it is set again. The page shows it with the frame of
 * that commit, or with a later one if that got lost.
 *
 * Returns whether the client set more than it has drawn.
 */
export function commitWindowGeometry(xdgSurface: XdgSurfaceState): boolean {
  const request = xdgSurface.pendingGeometry
  const bounds = request && treeBounds(xdgSurface.surface)
  if (!bounds) return false
  xdgSurface.pendingGeometry = null
  const window = intersectRect(request, bounds)
  if (!window) {
    throw new ProtocolError(
      xdgSurface.id,
      XdgSurfaceError.InvalidSize,
      'window geometry covers no part of the surface',
    )
  }
  xdgSurface.setGeometry = window
  return !sameRect(window, request)
}

/**
 * The part of a surface that is the window as the client last drew it, or `null` before it did.
 * The page works out its own for a client that never set one, from the frames that it has.
 */
export function windowGeometry(xdgSurface: XdgSurfaceState): Rect | null {
  return xdgSurface.setGeometry ?? treeBounds(xdgSurface.surface)
}
