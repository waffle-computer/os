import { intersectRect, logicalSurfaceSize, unionRect } from './damage'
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
  const { below, above } = surface.committedStack
  if (below.length + above.length === 0) return own
  let bounds = own
  for (const { sub, x, y } of below.concat(above)) {
    const inner = treeBounds(sub.surface)
    if (inner) bounds = unionRect(bounds, { ...inner, x: x + inner.x, y: y + inner.y })
  }
  return bounds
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
 * Takes the window geometry that the client set, once a commit has applied to the whole tree.
 *
 * It is cut to what the client's surfaces cover at that moment, and then holds until it is set
 * again. One sent with a discarded frame waits for the next frame, as it was not meant for the
 * image still on screen.
 */
export function commitWindowGeometry(xdgSurface: XdgSurfaceState, commit: CommittedFrame): void {
  const request = takeRequest(xdgSurface, commit)
  if (!request) return
  const bounds = treeBounds(xdgSurface.surface)
  const window = bounds && intersectRect(request, bounds)
  if (!window) {
    throw new ProtocolError(
      xdgSurface.id,
      XdgSurfaceError.InvalidSize,
      'window geometry covers no part of the surface',
    )
  }
  xdgSurface.setGeometry = window
}

/**
 * The part of a surface that is the window, or `null` without a buffer. The rest is the client's
 * own shadow. Until the client sets one, the window is all that its surfaces cover now.
 */
export function windowGeometry(xdgSurface: XdgSurfaceState): Rect | null {
  return xdgSurface.setGeometry ?? treeBounds(xdgSurface.surface)
}
