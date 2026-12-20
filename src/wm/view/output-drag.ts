import { LayoutMode, type WindowRect } from '../contract'
import { computeWorkArea, sameRect, type Point } from '../engine/geometry'
import { Presentation, ShellMode } from '../engine/model'
import type { DragPoint } from '../sensors/pointer'
import { project, type OutputViewport, type Stage } from './projection'
import type { ViewEngine } from './views'

export interface OutputDrop {
  readonly source: string
  readonly destination: string
  readonly windowId: string
  readonly mount: HTMLElement
  /** Destination-local frame corner. Other layouts place a new arrival themselves. */
  readonly corner: Point | null
  /** Recheck before committing, while the source registration still belongs to this request. */
  valid(): boolean
}

export interface OutputDragOptions {
  readonly readViewport?: (output: string) => OutputViewport | undefined
  readonly canTransfer?: (windowId: string, mount: HTMLElement) => boolean
  readonly onOutputDrop?: (drop: OutputDrop) => void
}

interface Destination extends Stage {
  readonly layer: HTMLElement
  readonly binding: AbortSignal | undefined
}

interface Pickup extends OutputDragOptions {
  readonly engine: ViewEngine
  readonly source: Destination
  readonly windowId: string
  readonly mount: HTMLElement
  readonly stages: readonly Destination[]
  registered(): boolean
}

interface Preview {
  readonly stage: Destination
  readonly rect: WindowRect
  readonly corner: Point | null
  readonly label: string
}

const PREVIEW_CLASS = 'wos-wm-transfer'
const LAYOUT_LABEL = {
  [LayoutMode.Tiling]: 'Tiling',
  [LayoutMode.Scrolling]: 'Scrolling',
} as const

export function bounds(layer: HTMLElement): WindowRect {
  const { left, top, width, height } = layer.getBoundingClientRect()
  return { x: left, y: top, width, height }
}

/** Fit the observer root to the pickup rectangle. Even a fully visible stage then
 * crosses its boundary on translation. A shrink can stay inside, so watch size too. */
function watchStage(
  { layer, rect }: Destination,
  signal: AbortSignal,
  invalidate: () => void,
): void {
  const view = layer.ownerDocument.defaultView
  if (!view || signal.aborted) return
  const { x, y, width, height } = rect
  const margins = [-y, x + width - view.innerWidth, y + height - view.innerHeight, -x]
  const check = () => {
    if (!signal.aborted && !sameRect(rect, bounds(layer))) invalidate()
  }
  const position = new view.IntersectionObserver(check, {
    rootMargin: margins.map((value) => `${Math.ceil(value)}px`).join(' '),
    threshold: 1,
  })
  const size = new view.ResizeObserver(check)
  position.observe(layer)
  size.observe(layer)
  signal.addEventListener(
    'abort',
    () => {
      position.disconnect()
      size.disconnect()
    },
    { once: true },
  )
}

function paint(stage: Destination, el: HTMLElement, { rect, label }: Preview): void {
  if (el.textContent !== label) el.textContent = label
  el.style.translate = `${rect.x}px ${rect.y}px`
  el.style.width = `${rect.width}px`
  el.style.height = `${rect.height}px`
  // A sibling stays fixed to the viewport even while the strip scrolls.
  if (!el.parentElement) stage.layer.parentElement?.append(el)
}

/** A projection of this pickup onto the attached stages. Only the sensor can cause a release. */
export class OutputDrag {
  readonly #pickup: Pickup
  readonly #watch = new AbortController()
  #destination: Destination | null = null
  #observing = false
  #element: HTMLElement | null = null
  #cancel: (() => void) | null = null
  #point: DragPoint
  #grip: Point | null = null

  constructor(pickup: Pickup, pointer: DragPoint) {
    this.#pickup = pickup
    this.#point = pointer
    const options = { signal: this.#watch.signal, once: true }
    for (const stage of pickup.stages) {
      stage.binding?.addEventListener('abort', () => this.end(), options)
      stage.sample?.lifetime.addEventListener('abort', () => this.end(), options)
    }
  }

  get local(): boolean {
    const { x, y, width, height } = this.#pickup.source.rect
    const point = this.#point
    return point.x >= x && point.x < x + width && point.y >= y && point.y < y + height
  }

  /** Local reentry needs no desktop calibration, but its pickup origin must still be current. */
  confirmLocal(): boolean {
    const { layer, rect } = this.#pickup.source
    return layer.isConnected && sameRect(rect, bounds(layer))
  }

  move(point: DragPoint, grip: Point): void {
    this.#point = point
    this.#grip = grip
    if (this.local || this.#watch.signal.aborted) return this.#clear()
    const stage = this.#hit()?.stage
    if (stage !== this.#destination) this.#clear()
    if (!stage || this.#cancel || !this.#current(false) || this.#watch.signal.aborted) return
    this.#destination = stage
    this.#schedule(stage)
  }

  /** Freeze the release itself. The shell may reserve the client before calling valid(). */
  release(): (() => void) | null {
    const { source, windowId, mount, engine, canTransfer, onOutputDrop } = this.#pickup
    if (!onOutputDrop) return null
    const target = this.#target(true)
    if (!target || this.#watch.signal.aborted) return null
    const destination = target.stage.id
    const layout = engine.layoutOf(destination)
    const valid = () =>
      this.#current(true) &&
      engine.layoutOf(destination) === layout &&
      engine.frame.get().outputs.get(destination)?.presentation === Presentation.Windows
    return () => {
      if (valid() && canTransfer?.(windowId, mount) !== false)
        onOutputDrop({
          source: source.id,
          destination,
          windowId,
          mount,
          corner: target.corner,
          valid,
        })
    }
  }

  end(): void {
    this.#watch.abort()
    this.#clear()
  }

  #clear(): void {
    this.#cancel?.()
    this.#cancel = null
    this.#element?.remove()
    this.#element = null
    this.#destination = null
  }

  #current(measure: boolean): boolean {
    const { engine, readViewport, stages, registered, windowId, source } = this.#pickup
    if (!readViewport || !registered()) return false
    for (const { sample, id, layer, binding, rect } of stages) {
      if (!sample || !binding || binding.aborted || sample.lifetime.aborted || !layer.isConnected)
        return false
      const now = readViewport(id)
      if (now?.lifetime !== sample.lifetime || now.revision !== sample.revision) return false
      if (measure && !sameRect(rect, bounds(layer))) return false
    }
    if (
      stages.some(
        (stage) => stage.binding?.aborted === true || stage.sample?.lifetime.aborted === true,
      )
    )
      return false
    return (
      registered() &&
      engine.shell === ShellMode.Desktop &&
      engine.get(windowId)?.output === source.id &&
      !engine.layers.some((layer) => layer.holdsFocus)
    )
  }

  #hit() {
    const { screenX, screenY } = this.#point
    if (screenX === undefined || screenY === undefined) return null
    return project(this.#pickup.stages, this.#pickup.source, this.#point, {
      x: screenX,
      y: screenY,
    })
  }

  #target(measure: boolean): Preview | null {
    const { engine, windowId, canTransfer, mount } = this.#pickup
    if (!this.#grip || canTransfer?.(windowId, mount) === false || !this.#current(measure))
      return null
    const hit = this.#hit()
    if (!hit) return null
    const { stage } = hit
    const frame = engine.frame.get()
    const output = frame.outputs.get(stage.id)
    const win = frame.windows.get(windowId)
    if (!win || output?.presentation !== Presentation.Windows) return null
    if (output.layout !== LayoutMode.Floating) {
      const label = `${win.label} · ${LAYOUT_LABEL[output.layout]}`
      return { stage, rect: computeWorkArea(output.viewport), label, corner: null }
    }
    const corner = { x: hit.pointer.x - this.#grip.x, y: hit.pointer.y - this.#grip.y }
    const rect = engine.previewFloating(windowId, stage.id, corner)
    if (!rect) return null
    return { stage, rect, label: win.label, corner: { x: rect.x, y: rect.y } }
  }

  #schedule(stage: Destination): void {
    const doc = stage.layer.ownerDocument
    const view = doc.defaultView
    if (!view) return
    const cancel = view.cancelAnimationFrame.bind(view)
    const tick = view.requestAnimationFrame(() => this.#draw(stage))
    this.#cancel = () => cancel(tick)
  }

  #draw(stage: Destination): void {
    if (this.#destination !== stage || this.#watch.signal.aborted) return
    this.#cancel = null
    // Movement and zoom need not deliver another pointer event.
    const next = this.#target(!this.#element)
    if (!next || next.stage !== this.#destination || this.#watch.signal.aborted)
      return this.#clear()
    if (!this.#observing) {
      this.#observing = true
      for (const output of this.#pickup.stages)
        watchStage(output, this.#watch.signal, () => this.end())
    }
    if (!this.#element) {
      this.#element = stage.layer.ownerDocument.createElement('div')
      this.#element.className = PREVIEW_CLASS
      this.#element.inert = true
      this.#element.setAttribute('aria-hidden', 'true')
    }
    paint(stage, this.#element, next)
    this.#schedule(stage)
  }
}
