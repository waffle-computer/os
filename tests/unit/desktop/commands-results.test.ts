import { expect, test } from 'bun:test'
import { CommandGroup, CommandIcon, type Command } from '../../../src/desktop/commands/list'
import { resultRange, resultRows } from '../../../src/desktop/commands/results'

const items: Command[] = Array.from({ length: 1000 }, (_, i) => ({
  title: String(i),
  group: CommandGroup.Files,
  icon: CommandIcon.File,
  run() {},
}))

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
