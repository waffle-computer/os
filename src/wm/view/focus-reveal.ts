import { LayoutMode, WindowKind } from '../contract'
import { DestinationKind, WmCommandKind, type PlaceCommand } from '../engine/commands'
import type { OutputView, WindowView, WmFrame } from '../engine/frame'
import { computeWorkArea, sameRect } from '../engine/geometry'
import { fitStart } from '../engine/layout-floating'
import { Presentation } from '../engine/model'
import { PointerDomEvent } from '../sensors/pointer'

const BLUR = 'blur'

/** Only this app's placement matters. A title update can publish a different WM frame. */
export function sameFocusPlacement(
  view: WindowView,
  output: OutputView,
  current: WmFrame,
): boolean {
  const next = current.windows.get(view.id)
  const screen = current.outputs.get(output.id)
  return (
    next?.focused === true &&
    next.visible &&
    !next.interacting &&
    next.output === output.id &&
    next.workspaceId === view.workspaceId &&
    sameRect(view.rect, next.rect) &&
    screen?.activeId === view.id &&
    screen.presentation === output.presentation &&
    screen.layout === output.layout &&
    screen.viewport === output.viewport
  )
}

interface Reveal {
  readonly layer: HTMLElement
  readonly target: Element
  readonly view: WindowView
  readonly output: OutputView
  readonly signal: AbortSignal
  current(): boolean
  moving(): boolean
  place(command: PlaceCommand): void
}

/** One keyboard target per output. Measure after both the WM slide and the app's own scroll. */
export class FocusReveal {
  #pending: { update(): void; stop(): void } | null = null

  /** A new placement can cancel a slide without firing its completion callback. */
  update(): void {
    this.#pending?.update()
  }

  request({ layer, target, view, output, signal, current, moving, place }: Reveal): void {
    this.#pending?.stop()
    if (output.layout !== LayoutMode.Floating || output.presentation !== Presentation.Windows)
      return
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
      this.#pending = null
    }
    const active = () => doc.hasFocus() && doc.activeElement === target && current()
    const observer = new win.IntersectionObserver(
      ([entry]) => {
        if (owner.signal.aborted) return
        stop()
        if (!entry?.rootBounds || !active() || moving()) return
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
    let observing = false
    const update = () => {
      if (!active()) return stop()
      if (observing || moving()) return
      observing = true
      observer.observe(target)
    }
    this.#pending = { update, stop }
    update()
  }
}
