import { createMemo, createSignal, onSettled, type Accessor } from 'solid-js'
import type { Command } from './list'

interface Range {
  readonly start: number
  readonly end: number
}

/** Keep a viewport on either side for wheel and touch scrolling. */
export function resultRange(count: number, first: number, page: number): Range {
  const top = Math.min(first, Math.max(0, count - page))
  return { start: Math.max(0, top - page), end: Math.min(count, top + 2 * page) }
}

/** A manually scrolled list still owns its active descendant, in logical order. */
export function resultRows(items: readonly Command[], range?: Range, pinned?: number) {
  if (!range) return { rows: items, index: (i: number) => i }
  const { start, end } = range
  const rows = items.slice(start, end)
  if (pinned === undefined) return { rows, index: (i: number) => start + i }
  if (pinned < start) {
    rows.unshift(items[pinned]!)
    return { rows, index: (i: number) => (i === 0 ? pinned : start + i - 1) }
  }
  rows.push(items[pinned]!)
  return { rows, index: (i: number) => (i === rows.length - 1 ? pinned : start + i) }
}

export function resultWindow(
  list: () => HTMLElement,
  items: Accessor<readonly Command[]>,
  query: Accessor<string>,
  active: Accessor<number>,
) {
  const searching = createMemo(() => Boolean(query().trim()))
  const count = createMemo(() => items().length)
  const [page, setPage] = createSignal(1)
  const [first, setFirst] = createSignal(() => {
    query()
    return 0
  })
  const range = createMemo(() => {
    if (!searching() || count() <= page()) return
    return resultRange(count(), first(), page())
  })
  // Moving within the rendered range must not invalidate the list.
  const pinned = createMemo(() => {
    const bounds = range()
    if (!bounds) return
    const index = active()
    if (index >= 0 && (index < bounds.start || index >= bounds.end)) return index
  })
  const visible = createMemo(() => resultRows(items(), range(), pinned()))

  onSettled(() => {
    const element = list()
    let height: number
    function scroll() {
      if (!height) return
      setFirst(Math.max(0, Math.floor(element.scrollTop / height)))
    }
    const resize = new ResizeObserver(() => {
      const style = element.ownerDocument.defaultView!.getComputedStyle(element)
      height = Number.parseFloat(style.getPropertyValue('--command-row-height'))
      setPage(Math.max(1, Math.ceil(element.clientHeight / height)))
      scroll()
    })
    resize.observe(element)
    element.addEventListener('scroll', scroll)
    return () => {
      resize.disconnect()
      element.removeEventListener('scroll', scroll)
    }
  })
  return { visible, count, searching }
}
