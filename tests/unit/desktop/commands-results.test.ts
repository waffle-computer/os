import { expect, test } from 'bun:test'
import { CommandGroup, CommandIcon, type Command } from '../../../src/desktop/commands/list'
import {
  optionIds,
  resultRange,
  resultRows,
  revealChoice,
} from '../../../src/desktop/commands/results'

const items: Command[] = Array.from({ length: 1000 }, (_, i) => ({
  title: String(i),
  group: CommandGroup.Files,
  icon: CommandIcon.File,
  run() {},
}))

test('an option keeps its ID independently of its position and its label', () => {
  const id = optionIds('results')
  const first = items[0]!
  const duplicate = { ...first }
  const original = id(first)
  expect(id(duplicate)).not.toBe(original)
  expect(id(first)).toBe(original)
  expect(id(undefined)).toBeUndefined()
  expect(optionIds('other')(first)).not.toBe(original)
})

test('a reordered choice follows the viewport only while it was visible', () => {
  const row = {
    getBoundingClientRect: () => ({ top: position - list.scrollTop, height: 40 }),
    scrollIntoView() {
      list.scrollTop = position
    },
  }
  let position = 800
  const list = {
    scrollTop: 0,
    querySelector: () => row,
    getBoundingClientRect: () => ({ top: 0, bottom: 400 }),
  }
  const reveal = revealChoice(() => list as unknown as HTMLElement)
  const chosen = { query: 'files', item: items[20], index: 20 }
  reveal(chosen)
  expect(list.scrollTop).toBe(800)
  list.scrollTop = 600
  position = 1600
  const moved = { ...chosen, index: 40 }
  reveal(moved, chosen)
  expect(list.scrollTop).toBe(1600)
  list.scrollTop = 0
  position = 1640
  const offscreen = { ...chosen, index: 41 }
  reveal(offscreen, moved)
  expect(list.scrollTop).toBe(0)
  position = 1680
  reveal({ ...chosen, item: items[21], index: 42 }, offscreen)
  expect(list.scrollTop).toBe(1680)
})

test('passive reordering uses the current row height after crossing the narrow breakpoint', () => {
  let height = 41
  let index = 20
  let scrollTop = 0
  const row = {
    getBoundingClientRect: () => ({ top: 7 + index * height - scrollTop, height }),
    scrollIntoView() {
      scrollTop = 7 + index * height
    },
  }
  const list = {
    get scrollTop() {
      return scrollTop
    },
    querySelector: () => row,
    getBoundingClientRect: () => ({ top: 0, bottom: 490, height: 490 }),
  }
  const reveal = revealChoice(() => list as unknown as HTMLElement)
  const chosen = { query: 'files', item: items[index], index }
  reveal(chosen)
  expect(scrollTop).toBe(827)
  height = 46
  scrollTop = 400
  index++
  reveal({ ...chosen, index }, chosen)
  expect(scrollTop).toBe(400)
})

test('a window pins the active command on either side in logical order', () => {
  const range = resultRange(items.length, 100, 10)
  for (const pinned of [0, undefined, items.length - 1]) {
    const { rows, index } = resultRows(items, range, pinned)
    const positions = rows.map((item, i) => {
      expect(items[index(i)]).toBe(item)
      return index(i)
    })
    expect(positions).toEqual(positions.toSorted((a, b) => a - b))
    if (pinned !== undefined) expect(rows).toContain(items[pinned]!)
    expect(rows).toContain(items[100]!)
    expect(rows).toContain(items[109]!)
    expect(rows).not.toContain(items[500]!)
  }
})

test('a shortened result set clamps stale scroll offsets to the last page', () => {
  const shorter = items.slice(0, 25)
  const { rows, index } = resultRows(shorter, resultRange(shorter.length, 950, 10))
  expect(rows.at(-1)).toBe(shorter.at(-1))
  expect(index(rows.length - 1)).toBe(shorter.length - 1)
  expect(rows).toContain(shorter[15]!)
})
