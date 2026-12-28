import {
  ResizeEdge,
  WindowStateKey,
  type ResizeEdgeValue,
  type WindowStateKeyValue,
} from '../contract'

/** Bind committed elements. Each return value releases only that registration. */
export interface FrameBindings {
  title(element: HTMLElement): () => void
  control(element: HTMLElement): () => void
  close(element: HTMLElement): () => void
  minimize(element: HTMLElement): () => void
  maximize(element: HTMLElement): () => void
  fullscreen(element: HTMLElement): () => void
  edge(element: HTMLElement, edge: Exclude<ResizeEdgeValue, typeof ResizeEdge.None>): () => void
}

export const PART_CLICK = 'click'

export const WmPart = {
  Frame: 'frame',
  Title: 'title',
  Control: 'control',
  Close: 'close',
  Minimize: 'minimize',
  Maximize: 'maximize',
  Fullscreen: 'fullscreen',
  Body: 'body',
  Edge: 'edge',
} as const

export type WmPartValue = (typeof WmPart)[keyof typeof WmPart]

/** The state each title-bar toggle flips. */
export const TOGGLE_PARTS: ReadonlyMap<WmPartValue, WindowStateKeyValue> = new Map([
  [WmPart.Minimize, WindowStateKey.Minimized],
  [WmPart.Maximize, WindowStateKey.Maximized],
  [WmPart.Fullscreen, WindowStateKey.Fullscreen],
])

/** Window actions keep the client's DOM focus. A host control keeps native focus and editing. */
export function isAction(part: WmPartValue): boolean {
  return part === WmPart.Close || TOGGLE_PARTS.has(part)
}

/** The same registration throughout a press, including on nested targets. */
export interface PartHit {
  readonly windowId: string
  readonly part: WmPartValue
  readonly edge: ResizeEdgeValue
  readonly element: HTMLElement
}

interface Registration extends PartHit {
  readonly slot: HTMLElement
  readonly frame: HTMLElement
}

interface Slots {
  readonly frame: HTMLElement
  readonly bar: HTMLElement
  readonly grips: HTMLElement
  readonly body: HTMLElement
}

/** A single lookup for a presentation's document sensors and delegated frame events. */
export class FrameTargets {
  readonly #layer: HTMLElement
  readonly #takeActivation: (event: MouseEvent, hit: PartHit) => boolean
  readonly #refs = new WeakMap<Element, Registration>()

  constructor(layer: HTMLElement, takeActivation: (event: MouseEvent, hit: PartHit) => boolean) {
    this.#layer = layer
    this.#takeActivation = takeActivation
  }

  bind(windowId: string, { frame, bar, grips, body }: Slots, signal: AbortSignal): FrameBindings {
    const register = (
      element: HTMLElement,
      part: WmPartValue,
      slot: HTMLElement,
      edge: ResizeEdgeValue = ResizeEdge.None,
    ) => {
      signal.throwIfAborted()
      if (!slot.contains(element)) throw new Error('Frame role outside its slot')
      if (this.#refs.has(element)) throw new Error('Frame element already bound')
      const ref = { windowId, part, edge, element, slot, frame }
      this.#refs.set(element, ref)
      const remove = () => {
        signal.removeEventListener('abort', remove)
        if (this.#refs.get(element) === ref) this.#refs.delete(element)
      }
      signal.addEventListener('abort', remove, { once: true })
      return remove
    }
    register(frame, WmPart.Frame, frame)
    register(body, WmPart.Body, body)
    return {
      title: (el) => register(el, WmPart.Title, bar),
      control: (el) => this.#control(el, signal, register(el, WmPart.Control, bar)),
      close: (el) => register(el, WmPart.Close, bar),
      minimize: (el) => register(el, WmPart.Minimize, bar),
      maximize: (el) => register(el, WmPart.Maximize, bar),
      fullscreen: (el) => register(el, WmPart.Fullscreen, bar),
      edge: (el, edge) => register(el, WmPart.Edge, grips, edge),
    }
  }

  /** Native controls act at the target, before the layer can check the captured click. */
  #control(el: HTMLElement, signal: AbortSignal, release: () => void): () => void {
    const guard = (event: MouseEvent) => {
      const hit = this.hit(event.target)
      if (hit?.element !== el || this.#takeActivation(event, hit)) return
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    el.addEventListener(PART_CLICK, guard, { capture: true, signal })
    return () => {
      el.removeEventListener(PART_CLICK, guard, true)
      release()
    }
  }

  hit(target: EventTarget | null): PartHit | null {
    if (!target || !('parentElement' in target) || !this.#layer.contains(target as Node))
      return null
    const start = target as HTMLElement
    for (let el: HTMLElement | null = start; el && el !== this.#layer; el = el.parentElement) {
      const ref = this.#refs.get(el)
      if (!ref) continue
      const { slot, frame } = ref
      if (!slot.contains(el) || (slot !== frame && slot.parentElement !== frame)) return null
      if (frame.parentElement !== this.#layer) return null
      return ref
    }
    return null
  }
}
