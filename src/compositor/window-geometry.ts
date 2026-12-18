import { intersectRect, logicalSurfaceSize } from './damage'
import type { Rect } from './ports'
import { XdgSurfaceError } from './protocol/enums'
import type { SurfaceState } from './surface'
import { ProtocolError } from './wire'
import type { XdgSurfaceState } from './xdg'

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

interface CommittedFrame {
  /** The commit put a new buffer on the surface. */
  readonly frameArrived: boolean
  /** The server dropped the commit's buffer, so the old image stays on screen. */
  readonly frameDiscarded: boolean
}

/** Takes the client's request, unless it waits for a frame that this commit did not bring. */
function takeRequest(xdgSurface: XdgSurfaceState, commit: CommittedFrame): Rect | null {
  const request = xdgSurface.pendingGeometry
  if (commit.frameDiscarded) {
    if (request) xdgSurface.geometryAwaitsFrame = true
    return null
  }
  if (xdgSurface.geometryAwaitsFrame && !commit.frameArrived) return null
  xdgSurface.pendingGeometry = null
  xdgSurface.geometryAwaitsFrame = false
  return request
}

/**
 * Works out which part of a surface is the window, once a commit has applied to the whole tree.
 * The rest is the client's own shadow.
 *
 * What the client sets is cut to what its surfaces cover at that moment, and then holds until it
 * is set again. A geometry sent with a discarded frame waits for the next frame, as it was not
 * meant for the image still on screen. Until the client sets one, the window is all it covers.
 */
export function commitWindowGeometry(xdgSurface: XdgSurfaceState, commit: CommittedFrame): void {
  const request = takeRequest(xdgSurface, commit)
  if (!request) {
    followTreeBounds(xdgSurface)
    return
  }
  const bounds = treeBounds(xdgSurface.surface)
  const window = bounds && intersectRect(request, bounds)
  if (!window) {
    throw new ProtocolError(
      xdgSurface.id,
      XdgSurfaceError.InvalidSize,
      'window geometry covers no part of the surface',
    )
  }
  xdgSurface.geometrySet = true
  xdgSurface.windowGeometry = window
}

/**
 * Makes a window whose client never set its geometry all that its surface tree covers, as the
 * tree is now. Called after every change to the tree that the window's own commit applied.
 */
export function followTreeBounds(xdgSurface: XdgSurfaceState): void {
  if (xdgSurface.geometrySet) return
  xdgSurface.windowGeometry = treeBounds(xdgSurface.surface)
}
