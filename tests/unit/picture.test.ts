import { expect, test } from 'bun:test'
import type { Terminal } from 'ghostty-webgpu'
import { TerminalPicture } from '../../src/terminal/picture'
import { FakeDocument } from './wm/fake-dom'

type Drawing = ReturnType<Terminal['prepareSurface']>
const ROWS = 2

/** A terminal two rows high, scrolled to its end. Each `prepareSurface` waits for the test. */
function setup() {
  const mount = new FakeDocument().createElement('div')
  const lines = ['gone', 'one', 'two']
  const drawings: PromiseWithResolvers<Awaited<Drawing>>[] = []
  const reports: unknown[] = []
  const state = { atOnce: false, releases: 0 }
  const terminal = {
    appearance: {
      font: { weight: 400, size: 16, family: 'monospace' },
      grid: { cellHeight: 20 },
      theme: {},
    },
    geometry: () => ({
      rows: ROWS,
      scrollbar: { offset: lines.length - ROWS, length: ROWS, total: lines.length },
    }),
    readLines: (start: number, end: number) => lines.slice(start, end).map((text) => ({ text })),
    releaseSurface: () => {
      state.releases++
      return 'released'
    },
    prepareSurface: (): Drawing => {
      const drawing = Promise.withResolvers<Awaited<Drawing>>()
      drawings.push(drawing)
      return state.atOnce ? 'ready' : drawing.promise
    },
  }
  const picture = new TerminalPicture(
    terminal as unknown as Terminal,
    () => mount as unknown as HTMLElement,
    (error) => reports.push(error),
  )
  const text = () => mount.children[0]?.textContent
  return { picture, lines, drawings, reports, state, text }
}

const settled = () => new Promise<void>((resolve) => setTimeout(resolve))

test('a picture that is there at once needs no text', () => {
  const { picture, drawings, state, text } = setup()
  picture.show()
  expect(drawings).toHaveLength(0)
  state.atOnce = true
  picture.release()
  picture.show()
  expect(text()).toBeUndefined()
  picture.show()
  expect(drawings).toHaveLength(1)
})

test('the text stands in, with new output, until the picture is ready', async () => {
  const { picture, lines, drawings, text } = setup()
  picture.release()
  expect(text()).toBeUndefined()
  picture.show()
  picture.show()
  expect(drawings).toHaveLength(1)
  expect(text()).toBe('one\ntwo')
  lines.push('three')
  picture.refreshText()
  expect(text()).toBe('two\nthree')
  drawings[0]!.resolve('ready')
  await settled()
  expect(text()).toBeUndefined()
  picture.refreshText()
  expect(text()).toBeUndefined()
})

test('a drawing that ends after the terminal hid again changes nothing', async () => {
  const { picture, drawings, text, reports } = setup()
  picture.release()
  picture.show()
  picture.release()
  expect(text()).toBeUndefined()
  picture.show()
  drawings[0]!.resolve('ready')
  await settled()
  expect(text()).toBe('one\ntwo')
  drawings[1]!.reject(new Error('The device is gone'))
  picture.dispose()
  await settled()
  expect(text()).toBeUndefined()
  expect(drawings).toHaveLength(2)
  expect(reports).toEqual([])
})

test('a failure is tried once more, and then the text stays until the next show', async () => {
  const { picture, lines, drawings, reports, state, text } = setup()
  picture.release()
  picture.show()
  drawings[0]!.reject(new Error('first'))
  await settled()
  expect(drawings).toHaveLength(2)
  expect(reports).toEqual([])
  drawings[1]!.resolve('cancelled')
  await settled()
  expect(reports).toEqual([new Error('first')])
  lines.push('three')
  picture.refreshText()
  expect(text()).toBe('two\nthree')
  state.atOnce = true
  picture.show()
  expect(text()).toBeUndefined()
})
