/** Window order: the ids of windows, each once. */

export function sameIds(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true
  return a.length === b.length && a.every((id, index) => b[index] === id)
}

/** `ids` with `id` moved before `before`, or to the end for `null` or one that is not there. */
export function moveBefore(ids: readonly string[], id: string, before: string | null): string[] {
  const others = ids.filter((other) => other !== id)
  const at = before === null ? -1 : others.indexOf(before)
  others.splice(at < 0 ? others.length : at, 0, id)
  return others
}
