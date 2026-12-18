/**
 * A damped spring stepped once per animation frame (niri/libadwaita parameters, mass 1). It is
 * solved in closed form from the current value and velocity, so a step of any length is exact,
 * and `retarget()` keeps both: a gesture that grabs a moving card continues from where it is
 * drawn, and a release hands the finger's velocity to the settle.
 */
export interface SpringParams {
  /** 1 is critically damped (no overshoot); below 1 bounces. */
  readonly dampingRatio: number
  readonly stiffness: number
}

export const SpringPreset = {
  /** niri's window and view movement. */
  Gesture: { dampingRatio: 1, stiffness: 800 },
  /** niri's workspace switch: switching apps settles a little faster. */
  AppSwitch: { dampingRatio: 1, stiffness: 1000 },
  /** The overview zooms out around a held card, and back, a little slower than cards move. */
  Zoom: { dampingRatio: 1, stiffness: 500 },
  /** A card that is picked up pops a little. */
  Raise: { dampingRatio: 0.7, stiffness: 600 },
} as const satisfies Record<string, SpringParams>

const MS_PER_SECOND = 1000
/** Damping ratios this close to 1 use the critically damped solution. */
const CRITICAL_EPSILON = 1e-6

export class Spring {
  value: number
  /** Units per second. */
  velocity = 0
  target: number
  #params: SpringParams
  /** The spring rests once it is this close to its target… */
  readonly #restDelta: number
  /** …and slower than this, in units per second. */
  readonly #restSpeed: number

  constructor(value: number, params: SpringParams, restDelta: number) {
    this.value = value
    this.target = value
    this.#params = clampParams(params)
    this.#restDelta = restDelta
    this.#restSpeed = restDelta * 10
  }

  get resting(): boolean {
    return (
      Math.abs(this.value - this.target) <= this.#restDelta &&
      Math.abs(this.velocity) <= this.#restSpeed
    )
  }

  /** Puts the spring at rest on `value` at once. */
  jump(value: number): void {
    this.value = value
    this.target = value
    this.velocity = 0
  }

  /**
   * Heads for `target` from where it is now, keeping its velocity unless one is given, with new
   * `params` when given.
   */
  retarget(target: number, velocity: number = this.velocity, params?: SpringParams): void {
    this.target = target
    this.velocity = velocity
    if (params) this.#params = clampParams(params)
  }

  /** Advances by `dtMs`; returns whether it is still moving. Lands exactly on rest. */
  step(dtMs: number): boolean {
    if (this.resting) {
      this.jump(this.target)
      return false
    }
    const t = Math.max(0, dtMs) / MS_PER_SECOND
    const omega = Math.sqrt(this.#params.stiffness)
    const zeta = this.#params.dampingRatio
    const d0 = this.value - this.target
    const v0 = this.velocity
    const next =
      1 - zeta <= CRITICAL_EPSILON ? critical(d0, v0, omega, t) : under(d0, v0, omega, zeta, t)
    this.value = this.target + next.displacement
    this.velocity = next.velocity
    if (!this.resting) return true
    this.jump(this.target)
    return false
  }
}

/** Underdamped or critical only: an overdamped spring would only settle slower. */
function clampParams(params: SpringParams): SpringParams {
  return { ...params, dampingRatio: Math.min(1, Math.max(0, params.dampingRatio)) }
}

interface SpringState {
  readonly displacement: number
  readonly velocity: number
}

/** d(t) = (A + Bt)·e^(−ωt), A = d0, B = v0 + ω·d0. */
function critical(d0: number, v0: number, omega: number, t: number): SpringState {
  const b = v0 + omega * d0
  const decay = Math.exp(-omega * t)
  return {
    displacement: (d0 + b * t) * decay,
    velocity: (v0 - omega * b * t) * decay,
  }
}

/** d(t) = e^(−ζωt)·(A cos ω_d t + B sin ω_d t), A = d0, B = (v0 + ζω·d0) / ω_d. */
function under(d0: number, v0: number, omega: number, zeta: number, t: number): SpringState {
  const damped = omega * Math.sqrt(1 - zeta * zeta)
  const decayRate = zeta * omega
  const b = (v0 + decayRate * d0) / damped
  const decay = Math.exp(-decayRate * t)
  const cos = Math.cos(damped * t)
  const sin = Math.sin(damped * t)
  return {
    displacement: decay * (d0 * cos + b * sin),
    velocity: decay * ((b * damped - decayRate * d0) * cos - (d0 * damped + decayRate * b) * sin),
  }
}
