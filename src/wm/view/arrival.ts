import type { CardLayout } from './cards'

/** A window that just opened in front, on its way there along the strip. */
export interface Arrival {
  readonly id: string
  /** The apps on screen as it opened, in strip order: it comes in beside them. */
  readonly beside: readonly string[]
  /** A zoom starts at the picker's scale and pitch, even when the keyboard shortens the app. */
  readonly picker?: CardLayout
}

/**
 * The windows `order` as the strip draws them during `arrival`: the apps it comes in beside stand
 * next to it, on their own side, so none of the windows between them passes by. The new window
 * itself keeps its slot, and by the time it fills the screen the others are out of sight.
 */
export function arrivalOrder(order: readonly string[], arrival: Arrival): readonly string[] {
  const at = order.indexOf(arrival.id)
  const open = arrival.beside.filter((id) => order.includes(id))
  if (at < 0 || open.length === 0) return order
  const isBefore = (id: string) => order.indexOf(id) < at
  const fromLeft = isBefore(open[0]!)
  const beside = open.filter((id) => isBefore(id) === fromLeft)
  const others = order.filter((id) => !beside.includes(id))
  const slot = others.indexOf(arrival.id) + (fromLeft ? 0 : 1)
  return others.slice(0, slot).concat(beside, others.slice(slot))
}

/** Which of the apps `drawn` side by side show with the strip on `slot`: two on the way between them. */
export function appsAt(drawn: readonly string[], slot: number): readonly string[] {
  const first = Math.min(Math.max(0, Math.floor(slot)), drawn.length - 1)
  return drawn.slice(first, Math.max(first, Math.ceil(slot)) + 1)
}
