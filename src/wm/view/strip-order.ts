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
 * How far, in slots, each card of `next` (and then `+ Term`) was drawn from its new place, for a
 * strip that was on slot `from` of `prev` and is now on slot `to`. `drawn` is how far a slot of
 * `prev` was from its own place already. A new card starts in its place.
 */
export function cardMoves(
  prev: readonly string[],
  next: readonly string[],
  from: number,
  to: number,
  drawn: (slot: number) => number,
): number[] {
  const moved = (was: number, slot: number) => was + drawn(was) - from - (slot - to)
  const cards = next.map((id, slot) => {
    const was = prev.indexOf(id)
    return was < 0 ? 0 : moved(was, slot)
  })
  return cards.concat(moved(prev.length, next.length))
}
