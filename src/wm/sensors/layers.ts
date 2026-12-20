import { WmCommandKind, type WmCommand } from '../engine/commands'
import type { LayerEntry } from '../engine/layers'

export interface LayerSensorEngine {
  readonly layers: readonly LayerEntry[]
  run(commands: readonly WmCommand[]): void
}

interface ContainerNode {
  readonly ownerDocument?: Document | null
  contains(other: Node | null): boolean
}

const OUTSIDE_PRESS_EVENT = 'pointerdown'

/** DOM nodes that belong to each layer, so presses can be judged inside or outside. */
export class LayerElements {
  readonly #elements = new Map<string, Set<ContainerNode>>()

  /** Registers `el` under `layerId` until `signal` aborts. */
  register(layerId: string, el: ContainerNode, signal: AbortSignal): void {
    if (signal.aborted) return
    const set = this.#elements.get(layerId) ?? new Set<ContainerNode>()
    if (set.has(el)) throw new Error('Layer element already registered')
    set.add(el)
    this.#elements.set(layerId, set)
    signal.addEventListener('abort', () => this.#unregister(layerId, el), { once: true })
  }

  contains(id: string, target: Node | null): boolean {
    const elements = this.#elements.get(id)
    if (!elements) return false
    for (const element of elements) {
      if (element.contains(target)) return true
    }
    return false
  }

  /** Every layer id with a registered element containing `target`. */
  layersContaining(target: EventTarget | null): string[] {
    const node = target as Node | null
    const inside: string[] = []
    for (const id of this.#elements.keys()) {
      if (this.contains(id, node)) inside.push(id)
    }
    return inside
  }

  /**
   * True when `layerId` has no registered DOM elements (headless/default) or at least one element
   * belonging to `doc`. Excludes layers whose registered elements all live in other documents.
   */
  belongsToDocument(layerId: string, doc: Document): boolean {
    const elements = this.#elements.get(layerId)
    if (!elements || elements.size === 0) return true
    for (const element of elements) {
      if (element.ownerDocument === undefined || element.ownerDocument === doc) return true
    }
    return false
  }

  #unregister(layerId: string, el: ContainerNode): void {
    const set = this.#elements.get(layerId)
    if (!set) return
    set.delete(el)
    if (set.size === 0) this.#elements.delete(layerId)
  }
}

/**
 * Dismisses the topmost outside-dismissable layer on a capture-phase `pointerdown` anywhere
 * outside it, for any button, before the press reaches a surface.
 */
export class LayerSensor implements EventListenerObject {
  readonly #doc: Document
  readonly #engine: LayerSensorEngine
  readonly #elements: LayerElements

  constructor(
    doc: Document,
    engine: LayerSensorEngine,
    elements: LayerElements,
    signal: AbortSignal,
  ) {
    this.#doc = doc
    this.#engine = engine
    this.#elements = elements
    doc.addEventListener(OUTSIDE_PRESS_EVENT, this, { capture: true, signal })
  }

  handleEvent(event: Event): void {
    const scopeLayerIds: string[] = []
    let anyOutside = false
    for (const layer of this.#engine.layers) {
      if (!this.#elements.belongsToDocument(layer.id, this.#doc)) continue
      scopeLayerIds.push(layer.id)
      if (layer.dismissOnOutside) anyOutside = true
    }
    if (!anyOutside) return
    const insideLayerIds = this.#elements.layersContaining(event.target)
    this.#engine.run([{ kind: WmCommandKind.LayerOutsidePress, insideLayerIds, scopeLayerIds }])
  }
}
