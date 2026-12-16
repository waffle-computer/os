import { ResizeEdge, type ResizeEdgeValue } from '../contract'

/** The `data-wm-part` vocabulary that frame chrome carries and sensors read. */
export const WmPart = {
  Frame: 'frame',
  Title: 'title',
  Close: 'close',
  Maximize: 'maximize',
  Fullscreen: 'fullscreen',
  Body: 'body',
  Edge: 'edge',
} as const

export type WmPartValue = (typeof WmPart)[keyof typeof WmPart]

/** Title-bar buttons: a press on one never focuses, raises or drags its window. */
const CONTROL_PARTS: ReadonlySet<WmPartValue> = new Set([
  WmPart.Close,
  WmPart.Maximize,
  WmPart.Fullscreen,
])

export function isControlPart(part: WmPartValue): boolean {
  return CONTROL_PARTS.has(part)
}

const PARTS: readonly string[] = Object.values(WmPart)
const EDGES: readonly number[] = Object.values(ResizeEdge)

/** The structural slice of an element that part lookup reads (fake DOMs in tests have it too). */
export interface PartNode {
  readonly dataset: DOMStringMap
  readonly parentElement: PartNode | null
}

export interface PartHit {
  readonly windowId: string
  readonly part: WmPartValue
  readonly edge: ResizeEdgeValue
  /** The press landed on the body itself or on the mount element directly inside it. */
  readonly direct: boolean
  /** The element carrying the innermost part. */
  readonly element: PartNode
}

function isPartNode(target: unknown): target is PartNode {
  return typeof target === 'object' && target !== null && 'dataset' in target
}

function partOf(node: PartNode): WmPartValue | null {
  const part = node.dataset.wmPart
  return part !== undefined && PARTS.includes(part) ? (part as WmPartValue) : null
}

function edgeOf(node: PartNode): ResizeEdgeValue {
  const edge = Number(node.dataset.wmEdge)
  return EDGES.includes(edge) ? (edge as ResizeEdgeValue) : ResizeEdge.None
}

/** Finds the frame part under an event target, or `null` outside window frames. */
export function hitPart(target: EventTarget | null): PartHit | null {
  if (!isPartNode(target)) return null
  let inner: PartNode | null = null
  let innerPart: WmPartValue | null = null
  for (let node: PartNode | null = target; node; node = node.parentElement) {
    const part = partOf(node)
    if (part === null) continue
    if (innerPart === null) {
      inner = node
      innerPart = part
    }
    if (part !== WmPart.Frame) continue
    const windowId = node.dataset.windowId
    if (windowId === undefined || !inner) return null
    const direct = innerPart === WmPart.Body && (inner === target || target.parentElement === inner)
    return { windowId, part: innerPart, edge: edgeOf(inner), direct, element: inner }
  }
  return null
}

export function markPart(el: HTMLElement, part: WmPartValue): void {
  el.dataset.wmPart = part
}
