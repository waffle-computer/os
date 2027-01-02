import { WindowKind } from '../contract'
import type { WindowView } from '../engine/frame'
import { COVERED } from './shown'

export interface Frame {
  readonly frame: HTMLElement
  readonly view: WindowView | null
}

export type Box = Pick<DOMRectReadOnly, 'left' | 'top' | 'right' | 'bottom'>

function covers(front: WindowView, back: WindowView): boolean {
  // A rounded corner can expose a square one underneath.
  if (back.borderless && !front.borderless) return false
  const a = front.rect
  const b = back.rect
  return (
    a.x <= b.x && a.y <= b.y && a.x + a.width >= b.x + b.width && a.y + a.height >= b.y + b.height
  )
}

/** The parts of `box` around the area that `front` takes out of it. */
function cutOut(box: Box, front: Box): Box[] {
  const left = Math.max(box.left, front.left)
  const right = Math.min(box.right, front.right)
  const top = Math.max(box.top, front.top)
  const bottom = Math.min(box.bottom, front.bottom)
  if (left >= right || top >= bottom) return [box]
  const around: Box[] = [
    { ...box, bottom: top },
    { ...box, top: bottom },
    { top, bottom, left: box.left, right: left },
    { top, bottom, left: right, right: box.right },
  ]
  return around.filter((part) => part.left < part.right && part.top < part.bottom)
}

/** Several windows can hide a box that none of them covers alone. */
export function isBoxCovered(box: Box, fronts: readonly Box[]): boolean {
  let exposed = [box]
  for (const front of fronts) exposed = exposed.flatMap((part) => cutOut(part, front))
  return exposed.length === 0
}

/** The style sheet hides a covered terminal. An app's surfaces can reach out of its frame. */
export function isHiddenByCover({ frame, view }: Frame): boolean {
  return view?.kind === WindowKind.Terminal && frame.hasAttribute(COVERED)
}

/**
 * Phone cards move independently of their base rectangles, so the strip alone decides
 * what is visible there.
 */
export function updateCoverage(
  frames: Iterable<Frame>,
  moving: (frame: HTMLElement) => boolean,
  single: boolean,
): Frame[] {
  const stack = Array.from(frames)
  const above: WindowView[] = []
  if (!single) stack.sort((a, b) => (b.view?.zIndex ?? 0) - (a.view?.zIndex ?? 0))
  for (const { frame, view } of stack) {
    if (!view) continue
    const still = !single && view.visible && !moving(frame)
    const covered = still && above.some((other) => covers(other, view))
    frame.toggleAttribute(COVERED, covered)
    if (still && !covered) above.push(view)
  }
  return stack
}
