import { expect, test } from 'bun:test'
import { formatDuration } from '../../src/ui/log'
import { summary } from '../../src/ui/summary'

test('boot durations round milliseconds and switch units at one second', () => {
  expect(formatDuration(0)).toBe('0 ms')
  expect(formatDuration(9.6)).toBe('10 ms')
  expect(formatDuration(999)).toBe('999 ms')
  expect(formatDuration(1000)).toBe('1.00 s')
  expect(formatDuration(1840)).toBe('1.84 s')
})

test('the summary keeps the waffle intact and breaks long labels on narrow grids', () => {
  for (const columns of [35, 39, 50, 80]) {
    const block = summary(1840, 8, columns)
    expect(block).toContain('255;197;61')
    const lines = Bun.stripANSI(block).split('\r\n')
    expect(lines.every((line) => line.length <= columns)).toBe(true)
    const widths = lines.flatMap((line) => line.trimStart().match(/^[▀▄█]+/)?.[0].length ?? [])
    expect(widths).toEqual([10, 12, 12, 12, 10])
    const content = lines.join('').replace(/\s|[▀▄█]/g, '')
    expect(content).toBe(
      'Bootedin1.84son8CPUsSourcegithub.com/waffle-computer/osHelptypehelp,pkglist,status,orreset',
    )
  }
})
