import type { WindowRect } from '../contract'
import type { Point } from '../engine/geometry'

interface Axis {
  readonly anchor: number
  readonly screenAtAnchor: number
  readonly scale: number
  readonly offsetError: number
  readonly scaleError: number
}

const Placement = { Measured: 'measured', Uncertain: 'uncertain' } as const

/** A host observation in layout viewport CSS pixels, before the stage inset. */
export interface OutputViewport {
  readonly lifetime: AbortSignal
  readonly revision: number
  readonly visual: {
    readonly left: number
    readonly top: number
    readonly width: number
    readonly height: number
  }
  readonly placement:
    | { readonly kind: typeof Placement.Measured; readonly x: Axis; readonly y: Axis }
    | { readonly kind: typeof Placement.Uncertain }
}

export interface Stage {
  readonly id: string
  readonly rect: WindowRect
  readonly sample: OutputViewport | undefined
}

interface Range {
  readonly low: number
  readonly high: number
  readonly value: number
}

const ROUNDING = 1
const MAX_GRIP_ERROR = 8

function reliable(axis: Axis): boolean {
  const { anchor, screenAtAnchor, scale, scaleError, offsetError } = axis
  return (
    [anchor, screenAtAnchor, scale, scaleError, offsetError].every(Number.isFinite) &&
    scale > scaleError &&
    scaleError >= 0 &&
    offsetError >= 0
  )
}

/** Intersect the trusted event's screen interval with the source calibration. */
function forward(axis: Axis, client: number, screen: number): Range | null {
  if (!reliable(axis)) return null
  const distance = client - axis.anchor
  const center = axis.screenAtAnchor + distance * axis.scale
  const error =
    axis.offsetError +
    Math.abs(distance) * axis.scaleError +
    ROUNDING * (axis.scale + axis.scaleError)
  const low = Math.max(screen - ROUNDING, center - error)
  const high = Math.min(screen + ROUNDING, center + error)
  if (low > high || !Number.isFinite(low + high)) return null
  return { low, high, value: screen }
}

function inverse(axis: Axis, screen: Range): Range | null {
  if (!reliable(axis)) return null
  const min = axis.scale - axis.scaleError
  const max = axis.scale + axis.scaleError
  const first = screen.low - axis.screenAtAnchor - axis.offsetError
  const last = screen.high - axis.screenAtAnchor + axis.offsetError
  const low = axis.anchor + Math.min(first / min, first / max)
  const high = axis.anchor + Math.max(last / min, last / max)
  const value = axis.anchor + (screen.value - axis.screenAtAnchor) / axis.scale
  return Number.isFinite(low + high + value) ? { low, high, value } : null
}

function clear(range: Range, start: number, end: number): boolean {
  return range.high < start || range.low >= end
}

function within(range: Range, start: number, end: number): boolean {
  return (
    Math.min(range.low, range.value) >= start &&
    Math.max(range.high, range.value) < end &&
    Math.max(range.value - range.low, range.high - range.value) <= MAX_GRIP_ERROR
  )
}

interface Hit<T extends Stage> {
  readonly stage: T
  readonly pointer: Point
}

/** A partial hit on any stage vetoes the crossing, even if another stage contains the point. */
export function project<T extends Stage>(
  stages: readonly T[],
  source: T,
  client: Point,
  screen: Point,
): Hit<T> | null {
  const placement = source.sample?.placement
  if (placement?.kind !== Placement.Measured) return null
  const sx = forward(placement.x, client.x, screen.x)
  const sy = forward(placement.y, client.y, screen.y)
  if (!sx || !sy) return null
  let hit: Hit<T> | null = null
  for (const stage of stages) {
    const { rect, sample } = stage
    if (sample?.placement.kind !== Placement.Measured || sample.lifetime.aborted) return null
    const { visual } = sample
    const x = inverse(sample.placement.x, sx)
    const y = inverse(sample.placement.y, sy)
    if (!x || !y) return null
    const left = Math.max(rect.x, visual.left)
    const right = Math.min(rect.x + rect.width, visual.left + visual.width)
    const upper = Math.max(rect.y, visual.top)
    const lower = Math.min(rect.y + rect.height, visual.top + visual.height)
    if (!(left < right && upper < lower)) return null
    if (clear(x, left, right) || clear(y, upper, lower)) continue
    if (stage === source || hit || !within(x, left, right) || !within(y, upper, lower)) return null
    hit = { stage, pointer: { x: x.value - rect.x, y: y.value - rect.y } }
  }
  return hit
}
