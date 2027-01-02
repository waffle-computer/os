import { WmPart, type WmPartValue } from './parts'

const DeltaMode = { Line: 1, Page: 2 } as const
const LINE_PX = 16

/** Horizontal trackpad motion, Shift+wheel, or a vertical wheel over the title or desktop. */
export function columnWheel(event: WheelEvent, part: WmPartValue | null, width: number): number {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return 0
  const { deltaMode, deltaX, deltaY, shiftKey } = event
  const sideways = Math.abs(deltaX) > Math.abs(deltaY)
  if (!sideways && !shiftKey && part !== null && part !== WmPart.Title) return 0
  const delta = sideways ? deltaX : deltaY
  if (!Number.isFinite(delta)) return 0
  if (deltaMode === DeltaMode.Line) return delta * LINE_PX
  if (deltaMode === DeltaMode.Page) return delta * width
  return delta
}
