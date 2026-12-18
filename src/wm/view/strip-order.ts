import { moveBefore } from '../engine/order'

/**
 * What happens to the phone's strip when its windows change. The strip is always on one card: the
 * one it heads for, or the one nearest to where a finger pulled it. Cards are told apart by their
 * window, so the strip stays on its card whatever opens or closes around it. The slot after the
 * last window is the `+ Term` card's.
 */

/**
 * The slot in `next` of the card in `slot` of `prev`. A card that closed gives its place to the
 * next one still there, or to the one before it at the end of the strip, wherever windows that
 * opened or came back put them.
 */
export function followCard(prev: readonly string[], next: readonly string[], slot: number): number {
  if (prev[slot] === undefined) return next.length
  const kept = (id: string) => next.includes(id)
  const card = prev.slice(slot).find(kept) ?? prev.slice(0, slot).findLast(kept)
  return card === undefined ? 0 : next.indexOf(card)
}

/**
 * The windows `next` with `held`, which is among them, where a finger has it in `prev`: before the
 * first card after it that is still there, or right after the last one before it.
 */
export function keepHeld(prev: readonly string[], next: readonly string[], held: string): string[] {
  const at = prev.indexOf(held)
  const others = next.filter((id) => id !== held)
  const kept = (id: string) => others.includes(id)
  const after = prev.slice(at + 1).find(kept)
  if (after !== undefined) return moveBefore(next, held, after)
  const before = prev.slice(0, at).findLast(kept)
  const slot = before === undefined ? 0 : others.indexOf(before) + 1
  return moveBefore(next, held, others[slot] ?? null)
}
