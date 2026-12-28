import { LayoutMode, WindowKind } from '../contract'
import { DestinationKind, WmCommandKind, type PlaceCommand } from '../engine/commands'
import type { OutputView, WindowView } from '../engine/frame'
import { computeWorkArea } from '../engine/geometry'
import { fitStart } from '../engine/layout-floating'
import { Presentation } from '../engine/model'
import { PointerDomEvent } from '../sensors/pointer'

const BLUR = 'blur'

/** Let the browser scroll the app first. Only a control still beyond the work area can move it. */
export function revealFocus(
  layer: HTMLElement,
  target: Element,
  view: WindowView,
  output: OutputView,
  signal: AbortSignal,
  place: (command: PlaceCommand) => void,
): void {
  if (output.layout !== LayoutMode.Floating || output.presentation !== Presentation.Windows) return
  if (view.kind !== WindowKind.App || !view.focused || view.interacting || signal.aborted) return
  const { rect } = view
  const work = computeWorkArea(output.viewport)
  const left = fitStart(rect.x, rect.width, work.x, work.width)
  const top = fitStart(rect.y, rect.height, work.y, work.height)
  if (left === rect.x && top === rect.y) return
  const doc = layer.ownerDocument
  const win = doc.defaultView
  if (!win || doc.activeElement !== target || !target.matches(':focus-visible')) return

  const owner = new AbortController()
  const stop = () => {
    owner.abort()
    observer.disconnect()
  }
  const observer = new win.IntersectionObserver(
    ([entry]) => {
      if (owner.signal.aborted) return
      stop()
      if (!entry?.rootBounds || !doc.hasFocus() || doc.activeElement !== target) return
      const box = entry.boundingClientRect
      if (!box.width || !box.height) return
      const startX = entry.rootBounds.left + work.x
      const startY = entry.rootBounds.top + work.y
      const x = box.left < startX || box.right > startX + work.width ? left : rect.x
      const y = box.top < startY || box.bottom > startY + work.height ? top : rect.y
      if (x === rect.x && y === rect.y) return
      place({
        kind: WmCommandKind.Place,
        id: view.id,
        to: { kind: DestinationKind.Position, x, y },
      })
    },
    { root: layer },
  )
  const options = { once: true, signal: owner.signal }
  signal.addEventListener('abort', stop, options)
  target.addEventListener(BLUR, stop, options)
  win.addEventListener(BLUR, stop, options)
  doc.addEventListener(PointerDomEvent.PointerDown, stop, { ...options, capture: true })
  observer.observe(target)
}
