export type Axis = Readonly<{
  anchor: number
  screenAtAnchor: number
  scale: number
  offsetError: number
  scaleError: number
}>

export const PlacementKind = {
  Measured: 'measured',
  Uncertain: 'uncertain',
} as const
export const Uncertainty = {
  Unmeasured: 'unmeasured',
  Changed: 'changed',
  Hidden: 'hidden',
  Inconsistent: 'inconsistent',
} as const
type Reason = (typeof Uncertainty)[keyof typeof Uncertainty]
export type Placement =
  | { readonly kind: typeof PlacementKind.Uncertain; readonly reason: Reason }
  | { readonly kind: typeof PlacementKind.Measured; readonly x: Axis; readonly y: Axis }

type Point = Pick<PointerEvent, 'screenX' | 'screenY' | 'clientX' | 'clientY'>
type Pair = { client: number; screen: number }
const ROUNDING = 1
const MIN_SPAN = 64
const SAMPLE_LIFETIME_MS = 10_000
const SAMPLE_LIMIT = 64

/** All offsets at the anchor compatible with this point and the endpoint gain interval. */
function offsets(p: Pair, anchor: number, low: number, high: number) {
  const left = anchor - p.client - ROUNDING
  const right = anchor - p.client + ROUNDING
  return {
    low: p.screen - ROUNDING + Math.min(left * low, left * high),
    high: p.screen + ROUNDING + Math.max(right * low, right * high),
  }
}

// For a common offset to exist, every point's lower bound on it must be at most
// every other point's upper bound. Each pair therefore bounds the same gain.
function gains(points: readonly Pair[]) {
  let low = 0,
    high = Infinity
  for (const a of points) {
    for (const b of points) {
      const distance = a.client - b.client + 2 * ROUNDING
      const delta = a.screen - b.screen - 2 * ROUNDING
      if (distance > 0) low = Math.max(low, delta / distance)
      if (distance < 0) high = Math.min(high, delta / distance)
      if ((distance === 0 && delta > 0) || low > high) return null
    }
  }
  if (!(low > 0) || !Number.isFinite(high)) return null
  return { low, high }
}

/** Undefined needs more movement. Null means that the samples contradict one another. */
function fit(points: Pair[], span: number): Axis | null | undefined {
  points.sort((a, b) => a.client - b.client)
  const first = points[0]!
  const last = points[points.length - 1]!
  const distance = last.client - first.client
  if (distance < Math.max(MIN_SPAN, span / 2)) return
  if (last.screen - first.screen <= 2 * ROUNDING) return null
  if (!points.some((p) => p.client > first.client && p.client < last.client)) return
  const range = gains(points)
  if (!range) return null
  const { low, high } = range
  const scale = low + (high - low) / 2
  const anchor = first.client + distance / 2
  let min = -Infinity
  let max = Infinity
  let minAtScale = -Infinity
  let maxAtScale = Infinity
  for (const p of points) {
    const range = offsets(p, anchor, low, high)
    min = Math.max(min, range.low)
    max = Math.min(max, range.high)
    const atScale = offsets(p, anchor, scale, scale)
    minAtScale = Math.max(minAtScale, atScale.low)
    maxAtScale = Math.min(maxAtScale, atScale.high)
  }
  if (minAtScale > maxAtScale || !Number.isFinite(min + max)) return null
  const screenAtAnchor = Math.max(minAtScale, Math.min(maxAtScale, (min + max) / 2))
  return {
    anchor,
    screenAtAnchor,
    scale,
    offsetError: Math.max(max - screenAtAnchor, screenAtAnchor - min),
    scaleError: (high - low) / 2,
  }
}

function consistent(axis: Axis, client: number, screen: number) {
  const distance = client - axis.anchor
  const estimate = axis.screenAtAnchor + distance * axis.scale
  const error = axis.offsetError + Math.abs(distance) * axis.scaleError
  return Math.abs(screen - estimate) <= error + ROUNDING * (1 + axis.scale + axis.scaleError)
}

/** One calibration per unchanged, visible document. Never retain DOM events or their targets. */
export class ViewportPlacement {
  #points: Point[] = []
  #started = 0
  #placement: Placement = { kind: PlacementKind.Uncertain, reason: Uncertainty.Unmeasured }

  get value() {
    return this.#placement
  }

  invalidate(reason: Reason) {
    this.#points.length = 0
    if (this.#placement.kind === PlacementKind.Uncertain && this.#placement.reason === reason)
      return
    this.#placement = { kind: PlacementKind.Uncertain, reason }
  }

  observe(
    { clientX, clientY, screenX, screenY }: Point,
    width: number,
    height: number,
    now: number,
  ) {
    if (![clientX, clientY, screenX, screenY].every(Number.isFinite))
      return this.invalidate(Uncertainty.Inconsistent)
    const fitNow = this.#placement
    if (fitNow.kind === PlacementKind.Measured) {
      if (!consistent(fitNow.x, clientX, screenX) || !consistent(fitNow.y, clientY, screenY))
        this.invalidate(Uncertainty.Inconsistent)
      return
    }
    if (now - this.#started > SAMPLE_LIFETIME_MS) this.#points.length = 0
    if (!this.#points.length) this.#started = now
    if (this.#points.length === SAMPLE_LIMIT)
      this.#points = this.#points.filter((_, i) => i % 2 === 0)
    this.#points.push({ clientX, clientY, screenX, screenY })
    if (this.#points.length < 3) return
    const x = fit(
      this.#points.map((p) => ({ client: p.clientX, screen: p.screenX })),
      width,
    )
    const y = fit(
      this.#points.map((p) => ({ client: p.clientY, screen: p.screenY })),
      height,
    )
    if (x === null || y === null) return this.invalidate(Uncertainty.Inconsistent)
    if (x && y) {
      this.#placement = { kind: PlacementKind.Measured, x, y }
      this.#points.length = 0
    }
  }
}
