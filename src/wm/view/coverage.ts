import { WindowKind } from '../contract'
import type { WindowView } from '../engine/frame'
import type { WindowMotion } from './motion'

interface Frame {
  readonly frame: HTMLElement
  readonly view: WindowView | null
}

const COVERED = 'data-wm-covered'

function covers(front: WindowView, back: WindowView): boolean {
  // A rounded corner can expose a square one underneath.
  if (back.borderless && !front.borderless) return false
  const a = front.rect
  const b = back.rect
  return (
    a.x <= b.x && a.y <= b.y && a.x + a.width >= b.x + b.width && a.y + a.height >= b.y + b.height
  )
}

/**
 * Each composited canvas splits the painted windows above and below it into separate tile sets.
 * Skip only the canvas, leaving the shadow, input and live terminal in place. Phone cards move
 * independently of their base rectangles, so the strip alone decides what is visible there.
 */
export function updateCoverage(
  frames: Iterable<Frame>,
  motion: WindowMotion,
  single: boolean,
): void {
  const stack = Array.from(frames)
  const above: WindowView[] = []
  if (!single) stack.sort((a, b) => (b.view?.zIndex ?? 0) - (a.view?.zIndex ?? 0))
  for (const { frame, view } of stack) {
    if (!view) continue
    const still = !single && view.visible && !motion.moving(frame)
    const covered = still && above.some((other) => covers(other, view))
    if (view.kind === WindowKind.Terminal) frame.toggleAttribute(COVERED, covered)
    if (still && !covered) above.push(view)
  }
}
