import type { WaylandConnection } from './connection'
import type { SurfaceCommitEvent } from './ports'

/** A subsurface whose parent is itself a subsurface. */
function isNested(conn: WaylandConnection, { surfaceId }: SurfaceCommitEvent): boolean {
  return Boolean(conn.surfaces.get(surfaceId)?.subsurface?.parent.subsurface)
}

/**
 * Takes nested subsurfaces out of a commit. `CompositorHost` mounts and places only the direct
 * subsurfaces of a window. A commit that holds a deeper one would draw it in the wrong place or,
 * with another kind of root, not be drawn at all. Delete this file once the host places them.
 *
 * A withheld buffer is released here, because nothing reads it. `sendAlone` receives the commits
 * that still need the host, without their pixels: it answers frame callbacks, and it may hold a
 * canvas for the surface from before the client nested it, to unmap or to publish a ticket on.
 */
export function withholdNestedSubsurfaces(
  conn: WaylandConnection,
  events: readonly SurfaceCommitEvent[],
  sendAlone: (event: SurfaceCommitEvent) => void,
): readonly SurfaceCommitEvent[] {
  const nested = events.filter((event) => isNested(conn, event))
  if (nested.length === 0) return events
  for (const event of nested) {
    if (event.buffer) conn.releaseCommittedSurfaceBuffer(event.surfaceId, event.buffer.bufferId)
    if (event.hasFrameCallbacks || !event.buffer) sendAlone({ ...event, bufferNeedsRead: false })
  }
  return events.filter((event) => !nested.includes(event))
}
