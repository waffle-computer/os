import { LayoutMode, type WindowRect } from '../contract'
import { DestinationKind, WmCommandKind, type Drop, type DropCommand } from '../engine/commands'
import { dropAt } from '../engine/drop'
import type { OutputView, WindowView, WmFrame } from '../engine/frame'
import { sameRect, sameSize, type Point, type Size } from '../engine/geometry'
import type { FrameClock } from '../engine/output'
import type { DragPoint } from '../sensors/pointer'
import type { OutputDrag } from './output-drag'
import { EdgeScroll, type EdgeZones } from './edge-scroll'
import type { DragHint, WmPartView } from './decoration'
import { Spring, SpringPreset } from './spring'

export const WindowDragConst = {
  /** A held window is drawn no larger than this where windows don't overlap. */
  HeldWidthPx: 360,
  HeldHeightPx: 320,
  /** The zones along both sides of the desktop that scroll the strip are this wide… */
  EdgeZonePx: 80,
  /** …and scroll it this fast, per second, with the pointer right on the edge. */
  EdgeSpeedPx: 1800,
  /** The hint for a place past the edge of the desktop stays this far inside it. */
  HintInsetPx: 3,
} as const

/** A dropped frame never advances the drag by more than this. */
const MAX_STEP_MS = 64
/** The scale rests once it is this close: a fraction of a pixel on any window. */
const SCALE_REST = 0.0005
/** The strip follows the pointer frame by frame, so it never scrolls smoothly by itself. */
const FOLLOW: ScrollBehavior = 'instant'
const SCROLL_EVENT = 'scroll'

const HELD = 'is-held'

export interface DragClock extends FrameClock {
  now(): number
}

/** How a window was drawn when it was let go, in the layer it is drawn in. */
export interface HeldPose extends Point {
  readonly width: number
}

/** A window as the pointer picks it up. */
export interface PickUp {
  readonly id: string
  readonly element: HTMLElement
  /** The layer that windows are drawn in, and where its top left corner is on the page. */
  readonly layer: HTMLElement
  readonly origin: Point
  readonly scroll: number
  /** Where the window is drawn, which a slide may not have finished. */
  readonly corner: Point
  /** Where the pointer pressed it, and where that is now, on the page. */
  readonly press: Point
  readonly pointer: DragPoint
  readonly crossing: OutputDrag | null
  readonly frame: WmFrame
  readonly clock: DragClock
  readonly hint: WmPartView<DragHint | null>
  /** Whether motion plays. */
  readonly animated: boolean
  /** Whether the window manager would run `command` now. */
  allows(command: DropCommand): boolean
}

function desktopZones(width: number): EdgeZones {
  return {
    topSpeed: WindowDragConst.EdgeSpeedPx,
    start: () => Math.max(0, width / 2 - WindowDragConst.EdgeZonePx),
  }
}

/** The scale that a window of this size is held at. */
function heldScale({ width, height }: Size): number {
  return Math.min(1, WindowDragConst.HeldWidthPx / width, WindowDragConst.HeldHeightPx / height)
}

/** Where a drop draws the window, if it names the point itself. */
function pointOf({ command }: Drop): Point | null {
  if (command.kind !== WmCommandKind.Place) return null
  return command.to.kind === DestinationKind.Position ? command.to : null
}

function away(from: Point, to: Point): Point {
  return { x: from.x - to.x, y: from.y - to.y }
}

/**
 * One window held by the pointer. Nothing else moves until it is let go: it is drawn under the
 * pointer, and its layout says what a drop there does. Where windows don't overlap it shrinks and
 * leaves an outline in its place, and near the sides it scrolls a strip. The engine hears of it
 * once, on a drop. Each frame writes a transform to the held window and reads no layout. Only the
 * hint is ever laid out again, when it goes to a place of another size.
 */
export class WindowDrag {
  readonly id: string
  readonly element: HTMLElement
  readonly #pickUp: PickUp
  /** Where the pointer holds the window, from its corner, at its full size. */
  #grip: Point
  readonly #scale: Spring
  readonly #edges: EdgeScroll | null = null
  #hint: DragHint | null = null
  readonly #abort = new AbortController()
  #frame: WmFrame
  /** Where the pointer is, from the top left corner of the layer as it shows. */
  #pointer: Point
  /** How far the strip has scrolled, with the part of a pixel it has yet to show. */
  #scroll: number
  #drawn: Point
  #target: DropCommand | null = null
  #tick: number | null = null
  #last = 0

  constructor(pickUp: PickUp) {
    const { id, element, layer, origin, scroll, corner, press, pointer, frame } = pickUp
    this.id = id
    this.element = element
    this.#pickUp = pickUp
    this.#frame = frame
    this.#scroll = scroll
    this.#drawn = corner
    this.#pointer = away(pointer, origin)
    const pressed = away(press, origin)
    this.#grip = away({ x: pressed.x + scroll, y: pressed.y }, corner)
    this.#scale = new Spring(1, SpringPreset.Gesture, SCALE_REST)
    element.classList.add(HELD)
    if (this.#output.layout !== LayoutMode.Floating) {
      this.#shrink(this.#view.rect)
    }
    if (this.#output.scrollLeft !== null) {
      const { width } = this.#output.viewport
      this.#edges = new EdgeScroll(width, this.#pointer.x - width / 2, desktopZones(width))
      const { signal } = this.#abort
      layer.addEventListener(SCROLL_EVENT, () => this.#onScroll(), { signal, passive: true })
      // Wherever a smooth scroll was headed, the strip stays where it is.
      this.#scrollTo(scroll)
    }
  }

  get crossing(): OutputDrag | null {
    return this.#pickUp.crossing
  }

  start(): void {
    this.crossing?.move(this.#pickUp.pointer, this.#grip)
    this.#schedule()
    this.#follow()
  }

  /** The command that letting the window go now runs, or `null` when that would change nothing. */
  get target(): DropCommand | null {
    return this.#target
  }

  /** The pointer is at `pointer` on the page. */
  move(pointer: DragPoint): void {
    this.crossing?.move(pointer, this.#grip)
    this.#pointer = away(pointer, this.#pickUp.origin)
    this.#edges?.move(this.#pointer.x - this.#output.viewport.width / 2)
    this.#schedule()
  }

  /** The windows changed around the held one, and `frame` is drawn. */
  update(frame: WmFrame): void {
    const before = this.#view.rect
    this.#frame = frame
    const { rect } = this.#view
    if (this.#output.layout !== LayoutMode.Floating && !sameSize(before, rect)) {
      this.#refit(before, rect)
    }
    this.#follow()
  }

  /** Stops following the pointer, once drawn where that is now. The window stays as it was held. */
  end(): HeldPose {
    this.stop()
    this.#follow()
    return { ...this.#drawn, width: this.#view.rect.width * this.#scale.value }
  }

  /** Stop scheduling without a final paint in a departing document. */
  stop(): void {
    this.#abort.abort()
    this.crossing?.end()
    if (this.#tick !== null) this.#pickUp.clock.cancelFrame(this.#tick)
    this.#tick = null
  }

  clearHint(): void {
    if (!this.#hint) return
    this.#hint = null
    this.#pickUp.hint.update(null)
  }

  /** The window is drawn as its frame has it again. */
  letGo(): void {
    this.element.classList.remove(HELD)
    this.element.style.transform = ''
  }

  get #view(): WindowView {
    return this.#frame.windows.get(this.id)!
  }

  get #output(): OutputView {
    return this.#frame.outputs.get(this.#view.output)!
  }

  /** The strip scrolls by whole pixels, so the held window never shivers against it. */
  get #offset(): number {
    return Math.round(this.#scroll)
  }

  #shrink(size: Size): void {
    const held = heldScale(size)
    if (this.#pickUp.animated) this.#scale.retarget(held)
    else this.#scale.jump(held)
    this.#schedule()
  }

  /** Its place got another size, and the window with it: it stays as wide in the pointer's hold. */
  #refit(before: Size, now: Size): void {
    const wider = now.width / before.width
    this.#grip = { x: this.#grip.x * wider, y: (this.#grip.y * now.height) / before.height }
    this.#scale.jump(this.#scale.value / wider)
    this.#shrink(now)
  }

  #schedule(): void {
    if (this.#tick !== null || this.#abort.signal.aborted) return
    const { clock } = this.#pickUp
    this.#last = clock.now()
    this.#tick = clock.requestFrame(() => this.#step())
  }

  #step(): void {
    this.#tick = null
    if (this.#abort.signal.aborted) return
    const dtMs = Math.min(MAX_STEP_MS, Math.max(0, this.#pickUp.clock.now() - this.#last))
    const easing = this.#scale.step(dtMs)
    const scrolling = this.#scrollAtEdge(dtMs)
    this.#follow()
    if (easing || scrolling) this.#schedule()
  }

  /** Scrolls the strip for a pointer near a side; returns whether it goes on. */
  #scrollAtEdge(dtMs: number): boolean {
    const edges = this.#edges
    if (!edges || (this.crossing && !this.crossing.local)) return false
    const asked = edges.step(dtMs)
    const { side } = edges
    if (side === 0) return false
    const { stripWidth, viewport } = this.#output
    const left = side > 0 ? stripWidth! - viewport.width - this.#scroll : this.#scroll
    if (left <= 0) return false
    if (asked > 0) this.#scrollTo(this.#scroll + side * Math.min(asked, left))
    return left > asked
  }

  #scrollTo(scroll: number): void {
    this.#scroll = scroll
    this.#pickUp.layer.scrollTo({ left: this.#offset, behavior: FOLLOW })
  }

  /** The user scrolled the strip some other way, or the browser did as it got shorter. */
  #onScroll(): void {
    const { scrollLeft } = this.#pickUp.layer
    if (Math.abs(scrollLeft - this.#offset) < 1) return
    this.#scroll = scrollLeft
    this.#schedule()
  }

  /** Draws the window under the pointer, and the hint for what a drop there does. */
  #follow(): void {
    if (this.crossing && !this.crossing.local) {
      this.#target = null
      if (this.#hint?.target && !this.#abort.signal.aborted) this.#showHint(null)
      return
    }
    const { id } = this
    const pointer = { x: this.#pointer.x + this.#offset, y: this.#pointer.y }
    const scale = this.#scale.value
    const corner = away(pointer, { x: this.#grip.x * scale, y: this.#grip.y * scale })
    const drop = dropAt(this.#frame, { id, pointer, corner })
    const allowed = drop !== null && this.#pickUp.allows(drop.command) ? drop : null
    this.#target = allowed?.command ?? null
    this.#drawn = (drop && pointOf(drop)) ?? corner
    const { x, y } = away(this.#drawn, this.#view.rect)
    this.element.style.transform = `translate(${x}px, ${y}px) scale(${scale})`
    if (!this.#abort.signal.aborted) this.#showHint(allowed?.hint ?? null)
  }

  #visibleTarget(at: WindowRect): WindowRect {
    const first = this.#offset + WindowDragConst.HintInsetPx
    const last = first + this.#output.viewport.width - 2 * WindowDragConst.HintInsetPx - at.width
    return { ...at, x: Math.min(last, Math.max(first, at.x)) }
  }

  #showHint(at: WindowRect | null): void {
    const floating = this.#output.layout === LayoutMode.Floating
    if (floating && !at) return this.clearHint()
    const prev = this.#hint
    const target = at && !floating ? this.#visibleTarget(at) : at
    const scrolling = this.#edges !== null && this.#edges.side !== 0
    const slide = Boolean(target && prev?.target && this.#pickUp.animated && !scrolling)
    const swap = this.#target?.kind === WmCommandKind.Swap
    const outline = this.#view.rect
    const sameTarget =
      target && prev?.target ? sameRect(target, prev.target) : target === prev?.target
    if (sameTarget && prev?.outline === outline && prev.swap === swap && prev.slide === slide)
      return
    this.#hint = { outline, target, slide, swap }
    this.#pickUp.hint.update(this.#hint)
  }
}
