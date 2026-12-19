import { LayoutMode, type WindowRect } from '../contract'
import type { Drop } from './commands'
import type { OutputView, WindowView, WmFrame } from './frame'
import { computeWorkArea, type Point } from './geometry'
import { floatingDrop } from './layout-floating'
import { columnDrop } from './layout-scrolling'
import { Presentation, ShellMode } from './model'
import { tileDrop } from './tile-drop'

/** A dragged window and the pointer that holds it, in the coordinates windows are laid out in. */
export interface DragPlace {
  readonly id: string
  readonly pointer: Point
  /** The window's top left corner, at its full size. */
  readonly corner: Point
}

function isFilled({ maximized, fullscreen }: WindowView): boolean {
  return maximized || fullscreen
}

function windowsOn(frame: WmFrame, output: OutputView): readonly WindowView[] {
  return output.windowIds.flatMap((id) => frame.windows.get(id) ?? [])
}

/** Whether window `id` can be dragged as `frame` shows it. */
export function draggable(frame: WmFrame, id: string): boolean {
  const view = frame.windows.get(id)
  const output = view && frame.outputs.get(view.output)
  if (!output || !view.visible) return false
  if (frame.shell !== ShellMode.Desktop || output.presentation !== Presentation.Windows)
    return false
  switch (output.layout) {
    case LayoutMode.Floating:
      // Windows overlap here, so one that fills the desktop is in the way of no other.
      return !isFilled(view)
    case LayoutMode.Scrolling:
    case LayoutMode.Tiling:
      return !windowsOn(frame, output).some(isFilled)
  }
}

/** What letting a window that is `draggable` go does, as its layout sees it; `null` for nothing. */
export function dropAt(frame: WmFrame, { id, pointer, corner }: DragPlace): Drop | null {
  const { output: outputId, rect, titleBarHeightPx } = frame.windows.get(id)!
  const output = frame.outputs.get(outputId)!
  const work = computeWorkArea(output.viewport)
  switch (output.layout) {
    case LayoutMode.Floating:
      return floatingDrop(id, rect, corner, work, titleBarHeightPx)
    case LayoutMode.Scrolling:
      return columnDrop(rectsOn(frame, output), id, pointer)
    case LayoutMode.Tiling:
      return tileDrop({ id, pointer, tiles: rectsOn(frame, output), work })
  }
}

function rectsOn(frame: WmFrame, output: OutputView): ReadonlyMap<string, WindowRect> {
  return new Map(windowsOn(frame, output).map(({ id, rect }) => [id, rect]))
}
