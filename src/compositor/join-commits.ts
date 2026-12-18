import { geometriesCompatible, joinDamage, type BufferGeometry } from './damage'
import type { Rect, SurfaceCommitEvent } from './ports'
import { HoldStage } from './surface'

function geometryOf(event: SurfaceCommitEvent): BufferGeometry {
  const { width, height } = event.buffer ?? event.webGpuBuffer ?? { width: 0, height: 0 }
  return {
    width,
    height,
    scale: event.bufferScale,
    transform: event.bufferTransform,
    viewport: event.viewport,
  }
}

function sameRect(a: Rect | null, b: Rect | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

/** What changed in the newer buffer since the page last got one, when it never got the older. */
function damageOf(
  older: SurfaceCommitEvent,
  newer: SurfaceCommitEvent,
  isSameShape: boolean,
): Pick<SurfaceCommitEvent, 'surfaceDamage' | 'bufferDamage'> {
  const { buffer } = newer
  if (buffer && (!older.buffer || older.frameMissing || !isSameShape)) {
    const everything = { x: 0, y: 0, width: buffer.width, height: buffer.height }
    return { surfaceDamage: [], bufferDamage: [everything] }
  }
  return {
    surfaceDamage: joinDamage(older.surfaceDamage, newer.surfaceDamage),
    bufferDamage: joinDamage(older.bufferDamage, newer.bufferDamage),
  }
}

/**
 * One commit for two of the same surface, of which the page has neither. Each says all there is
 * to say about the surface, so the newer one counts, with what the older one still has to show.
 */
export function joinCommits(
  older: SurfaceCommitEvent,
  newer: SurfaceCommitEvent,
): SurfaceCommitEvent {
  const toRead = newer.toRead ?? older.toRead
  const bringsFrame =
    newer.bufferChanged || (newer.toRead !== null && newer.toRead !== older.toRead)
  const isSameShape = geometriesCompatible(geometryOf(older), geometryOf(newer))
  // A commit that shows nothing new leaves the answer to what the window draws next.
  const isAnswer =
    bringsFrame || !isSameShape || !sameRect(older.windowGeometry, newer.windowGeometry)
  return {
    ...newer,
    ...damageOf(older, newer, isSameShape),
    bufferChanged: older.bufferChanged || newer.bufferChanged,
    toRead: toRead?.stage === HoldStage.Reading ? toRead : null,
    frameMissing: newer.frameMissing || (older.frameMissing && !bringsFrame),
    answers: isAnswer ? newer.answers : older.answers,
  }
}
