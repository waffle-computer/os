import { REDUCED_MOTION_QUERY, WindowKind, type WindowRect } from '../contract'
import type { WindowView } from '../engine/frame'
import type { Point, Size } from '../engine/geometry'
import { PaintOrder } from './paint-order'
import { FrameClass } from './frame-dom'
import type { FrameNodes } from './frame-parts'

/** Only the presentation moves. The client gets its final size in one configure. */
const EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)'
const QUAD_OUT = 'cubic-bezier(0.5, 1, 0.89, 1)'
const Motion = {
  Enter: { duration: 240, easing: QUAD_OUT },
  Exit: { duration: 200, easing: QUAD_OUT },
  Fade: { duration: 140, easing: EASE_OUT },
  Phone: { duration: 180, easing: EASE_OUT },
  Slide: { duration: 220, easing: EASE_OUT },
  Minimize: { duration: 260, easing: 'cubic-bezier(0.45, 0, 0.55, 1)' },
} as const
const OPEN_SCALE = 0.9
const MINIMIZED_SCALE = 0.2

const NO_TRANSFORM = 'none'
const LANDING = 'is-landing'

const REST = { transform: NO_TRANSFORM, opacity: 1 }
const FADE_IN: Keyframe[] = [{ opacity: 0 }, { opacity: 1 }]
const FADE_OUT: Keyframe[] = [{ opacity: 1 }, { opacity: 0 }]

interface Effect {
  readonly animation: Animation
  /** A departure must release its paint even if it was interrupted. */
  readonly release?: () => void
}

export interface Slide extends Point {
  readonly scale?: Size
  readonly opacity?: string
}

function offsetTransform(offset: Point): string {
  return `translate(${offset.x}px, ${offset.y}px)`
}

function drawnRect(el: HTMLElement, origin: DOMRectReadOnly, scrollLeft: number): WindowRect {
  const { left, top, width, height } = el.getBoundingClientRect()
  return { x: left - origin.left + scrollLeft, y: top - origin.top, width, height }
}

function tucked(rect: WindowRect, scale: number, bottom = rect.y + rect.height): Keyframe {
  const x = (rect.width * (1 - scale)) / 2
  const y = bottom - rect.y - rect.height * scale
  return { transform: `${offsetTransform({ x, y })} scale(${scale})`, opacity: 0 }
}

export class WindowMotion {
  readonly #reduced: MediaQueryList | null
  readonly #allowed: () => boolean
  readonly #active = new Map<HTMLElement, Effect>()
  readonly order = new PaintOrder()

  constructor(doc: Document, allowed: () => boolean) {
    this.#allowed = allowed
    this.#reduced = doc.defaultView?.matchMedia?.(REDUCED_MOTION_QUERY) ?? null
  }

  get enabled(): boolean {
    return this.#reduced !== null && !this.#reduced.matches && this.#allowed()
  }

  /** The phone strip owns its transform. */
  enter(nodes: FrameNodes, single: boolean, done: () => void): void {
    if (single) return this.#play(nodes.frame, FADE_IN, Motion.Phone, done)
    const start = tucked(nodes.view!.rect, OPEN_SCALE)
    this.#play(nodes.frame, [start, REST], Motion.Enter, done)
  }

  moving(el: HTMLElement): boolean {
    return this.#active.has(el)
  }

  /** Only an interruption needs a style read. Read before cancelling the effect. */
  #interrupt(el: HTMLElement): Keyframe | null {
    if (!this.moving(el)) return null
    const style = el.ownerDocument.defaultView?.getComputedStyle(el)
    const pose = style && { transform: style.transform, opacity: style.opacity }
    this.stop(el)
    return pose ?? null
  }

  /** Keep the logical hidden flag and the last strip position while the inert pixels depart. */
  minimize(el: HTMLElement, view: WindowView, bottom: number, done: () => void): void {
    const current = this.#interrupt(el)
    if (!this.enabled) return
    const small = tucked(view.rect, MINIMIZED_SCALE, bottom)
    if (!view.minimized) {
      this.#play(el, [current ?? small, REST], Motion.Minimize, done)
      return
    }
    const unstack = this.order.hold(el)
    const release = () => {
      unstack()
      el.classList.remove(FrameClass.Minimizing)
      el.inert = false
      el.style.translate = `${view.rect.x}px ${view.rect.y}px`
    }
    el.classList.add(FrameClass.Minimizing)
    this.#play(el, [current ?? REST, small], Motion.Minimize, undefined, release)
  }

  /** A held window keeps its pose. Wayland has already unmapped the client's buffers. */
  exit(nodes: FrameNodes, fadeOnly: boolean, detach: () => void): void {
    const { frame } = nodes
    const current = this.#interrupt(frame)
    if (!this.enabled) return detach()
    if (fadeOnly) return this.#play(frame, FADE_OUT, Motion.Fade, undefined, detach)
    const unstack = this.order.hold(frame)
    const release = () => {
      unstack()
      detach()
    }
    if (nodes.view?.kind === WindowKind.Wayland) {
      this.#play(frame, FADE_OUT, Motion.Fade, undefined, release)
      return
    }
    this.#play(
      frame,
      [current ?? REST, tucked(nodes.view!.rect, OPEN_SCALE)],
      Motion.Exit,
      undefined,
      release,
    )
  }

  stop(el: HTMLElement): void {
    const effect = this.#active.get(el)
    if (!effect) return
    this.#active.delete(el)
    effect.animation.cancel()
    effect.release?.()
  }

  /** A new presentation must never inherit a departing window. */
  stopAll(): void {
    for (const el of Array.from(this.#active.keys())) this.stop(el)
  }

  /** Document destruction owns the DOM. Do not change focus, visibility or inertness. */
  forget(el: HTMLElement): void {
    const effect = this.#active.get(el)
    if (!effect) return
    this.#active.delete(el)
    effect.animation.onfinish = null
    effect.animation.oncancel = null
  }

  /** On an interrupted zoom, fit both corners of the drawn box, even if the new origin is unchanged. */
  slideOrigin(
    el: HTMLElement,
    layer: HTMLElement,
    scrollLeft: number,
    prev: WindowView,
    view: WindowView,
  ): Slide {
    const live = this.moving(el)
    const from = live ? drawnRect(el, layer.getBoundingClientRect(), scrollLeft) : prev.rect
    const to = view.rect
    const offset = { x: from.x - to.x, y: from.y - to.y }
    if (prev.maximized === view.maximized && prev.fullscreen === view.fullscreen) return offset
    const opacity = live ? el.ownerDocument.defaultView?.getComputedStyle(el).opacity : undefined
    return {
      ...offset,
      scale: { width: from.width / to.width, height: from.height / to.height },
      opacity,
    }
  }

  pickUp(el: HTMLElement, origin: DOMRectReadOnly, scrollLeft: number, base: Point): Point {
    if (!this.moving(el)) return { x: 0, y: 0 }
    const drawn = drawnRect(el, origin, scrollLeft)
    this.stop(el)
    return { x: drawn.x - base.x, y: drawn.y - base.y }
  }

  slide(el: HTMLElement, from: Slide, done: () => void): void {
    const { scale, opacity } = from
    if (!scale && from.x === 0 && from.y === 0) return
    const zoom = scale ? ` scale(${scale.width}, ${scale.height})` : ''
    const transform = offsetTransform(from) + zoom
    const frames = opacity
      ? [{ transform, opacity }, REST]
      : [{ transform }, { transform: NO_TRANSFORM }]
    this.#play(el, frames, Motion.Slide, done)
  }

  land(el: HTMLElement, from: Point, scale: number, done: () => void): void {
    this.stop(el)
    if (from.x === 0 && from.y === 0 && scale === 1) return
    el.classList.add(LANDING)
    const transform = `${offsetTransform(from)} scale(${scale})`
    this.#play(el, [{ transform }, { transform: NO_TRANSFORM }], Motion.Slide, done, () =>
      el.classList.remove(LANDING),
    )
  }

  #play(
    el: HTMLElement,
    keyframes: Keyframe[],
    timing: KeyframeAnimationOptions,
    done?: () => void,
    release?: () => void,
  ): void {
    this.stop(el)
    if (!this.enabled || typeof el.animate !== 'function') return release?.()
    const animation = el.animate(keyframes, {
      ...timing,
      fill: release ? 'forwards' : 'none',
    })
    this.#active.set(el, { animation, release })
    const settle = () => {
      if (this.#active.get(el)?.animation !== animation) return
      this.stop(el)
      done?.()
    }
    animation.onfinish = settle
    animation.oncancel = settle
  }
}
