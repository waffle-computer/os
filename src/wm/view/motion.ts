/**
 * Fire-and-forget window motion. Everything animates composite-only properties (`opacity` and
 * `transform`); a frame's base position lives in the CSS `translate` property, so a `transform`
 * animation that ends at `none` lands exactly on it. Size is never animated: the new size applies
 * at once and the client gets one configure.
 */
export const WindowMotionConst = {
  EnterMs: 180,
  ExitMs: 140,
  SlideMs: 220,
  /** The shared easing token (also in `style.css`). */
  Easing: 'cubic-bezier(0.23, 1, 0.32, 1)',
  /** Open and close travel this far on the y axis. */
  OffsetPx: 6,
} as const

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'
const NO_TRANSFORM = 'none'
const FILL_FORWARDS = 'forwards'
const RUNNING: AnimationPlayState = 'running'

export interface Offset {
  readonly x: number
  readonly y: number
}

/** The slice of an element motion needs; fake DOMs without WAAPI skip animation. */
interface Animatable {
  animate?: Element['animate']
  getBoundingClientRect(): { readonly left: number; readonly top: number }
}

function offsetTransform(offset: Offset): string {
  return `translate(${offset.x}px, ${offset.y}px)`
}

const FADE_IN: Keyframe[] = [{ opacity: 0 }, { opacity: 1 }]

function riseIn(px: number): Keyframe[] {
  return [
    { opacity: 0, transform: `translateY(${px}px)` },
    { opacity: 1, transform: NO_TRANSFORM },
  ]
}

export class WindowMotion {
  readonly #reduced: MediaQueryList | null
  readonly #entering = new WeakSet<HTMLElement>()
  readonly #slides = new WeakMap<object, Animation>()

  constructor(doc: Document) {
    const view = doc.defaultView
    this.#reduced =
      typeof view?.matchMedia === 'function' ? view.matchMedia(REDUCED_MOTION_QUERY) : null
  }

  /** Users who ask for reduced motion get none; drags and configures never animate anyway. */
  get enabled(): boolean {
    return this.#reduced !== null && !this.#reduced.matches
  }

  /**
   * Fades `el` in as it rises `risePx`. Without a rise the animation leaves `transform` alone: a
   * running one would draw over the element's own, and hide what a finger does with it.
   */
  enter(el: HTMLElement, risePx: number, done: () => void): void {
    const animation = this.#animate(
      el,
      risePx === 0 ? FADE_IN : riseIn(risePx),
      WindowMotionConst.EnterMs,
    )
    if (!animation) return
    this.#entering.add(el)
    const settle = () => {
      this.#entering.delete(el)
      done()
    }
    animation.onfinish = settle
    animation.oncancel = settle
  }

  /** While fading or sliding, the final rectangle cannot establish coverage in either direction. */
  moving(el: HTMLElement): boolean {
    return this.#entering.has(el) || this.#slides.has(el)
  }

  /** Fades `el` out, then calls `done`; without motion `done` runs at once. */
  exit(el: HTMLElement, done: () => void): void {
    const animation = this.#animate(
      el,
      [
        { opacity: 1, transform: NO_TRANSFORM },
        { opacity: 0, transform: `translateY(${WindowMotionConst.OffsetPx}px)` },
      ],
      WindowMotionConst.ExitMs,
      FILL_FORWARDS,
    )
    if (!animation) {
      done()
      return
    }
    animation.onfinish = done
    animation.oncancel = done
  }

  /**
   * The offset of where `el` is drawn now inside `layer`, scrolled by `scrollLeft`, from `base`,
   * if a slide is still running; otherwise `null`. Only an interrupted slide reads layout.
   */
  liveOffset(el: HTMLElement, layer: HTMLElement, scrollLeft: number, base: Offset): Offset | null {
    const running = this.#slides.get(el)
    if (running?.playState !== RUNNING) return null
    const box = (el as Animatable).getBoundingClientRect()
    const origin = (layer as Animatable).getBoundingClientRect()
    return {
      x: box.left - origin.left + scrollLeft - base.x,
      y: box.top - origin.top - base.y,
    }
  }

  /** Ends a running slide at once: the frame jumps to its base position. */
  stopSlide(el: HTMLElement): void {
    const slide = this.#slides.get(el)
    this.#slides.delete(el)
    slide?.cancel()
  }

  /** Slides `el` from `from` (relative to its new base position) to the base position. */
  slide(el: HTMLElement, from: Offset, done: () => void): void {
    this.stopSlide(el)
    if (from.x === 0 && from.y === 0) return
    const animation = this.#animate(
      el,
      [{ transform: offsetTransform(from) }, { transform: NO_TRANSFORM }],
      WindowMotionConst.SlideMs,
    )
    if (!animation) return
    this.#slides.set(el, animation)
    const settle = () => {
      if (this.#slides.get(el) !== animation) return
      this.#slides.delete(el)
      done()
    }
    animation.onfinish = settle
    animation.oncancel = settle
  }

  #animate(
    el: HTMLElement,
    keyframes: Keyframe[],
    duration: number,
    fill?: FillMode,
  ): Animation | null {
    const target = el as Animatable
    if (!this.enabled || typeof target.animate !== 'function') return null
    return el.animate(keyframes, { duration, easing: WindowMotionConst.Easing, fill })
  }
}
