import type { LayerSensorEngine } from './layers'
import { PointerDomEvent } from './pointer'

// A press on the phone handle and a click on a hosted control have their own DOM listeners.
// Block them before the target, even when a previously captured pointer bypasses hit testing.
const BACKGROUND_EVENTS = [
  PointerDomEvent.PointerDown,
  PointerDomEvent.PointerMove,
  PointerDomEvent.PointerUp,
  PointerDomEvent.PointerCancel,
  PointerDomEvent.MouseDown,
  PointerDomEvent.Click,
  PointerDomEvent.ContextMenu,
  PointerDomEvent.Wheel,
  'dblclick',
  'mouseup',
  'touchstart',
  'touchmove',
  'touchend',
  'focusin',
]

/** All presentations yield to one DOM subtree until the shell releases it. */
export class ExclusiveInput {
  #owner: { root: HTMLElement; lifetime: AbortController } | null = null

  get active(): boolean {
    return this.#owner !== null
  }

  set(root: HTMLElement | null): boolean {
    if ((this.#owner?.root ?? null) === root) return false
    this.#owner?.lifetime.abort()
    this.#owner = root && { root, lifetime: new AbortController() }
    return true
  }

  /** Only the exclusive period needs non-passive wheel and touch listeners. */
  bind(doc: Document, binding: AbortSignal): void {
    if (!this.#owner) return
    const signal = AbortSignal.any([binding, this.#owner.lifetime.signal])
    for (const type of BACKGROUND_EVENTS) {
      doc.addEventListener(type, this, { capture: true, passive: false, signal })
    }
  }

  handleEvent(event: Event): void {
    if (!this.#owner || this.#owner.root.contains(event.target as Node | null)) return
    event.preventDefault()
    event.stopImmediatePropagation()
  }
}

/** Even a press inside the exclusive controls must leave background layers alone. */
export function backgroundLayers(
  engine: LayerSensorEngine,
  input: ExclusiveInput,
): LayerSensorEngine {
  return {
    get layers() {
      return input.active ? [] : engine.layers
    },
    run: (commands) => engine.run(commands),
  }
}
