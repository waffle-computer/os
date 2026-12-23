import { afterEach, beforeEach, expect, jest, spyOn, test } from 'bun:test'
import {
  reportUnread,
  shellEnded,
  type ProcessFiles,
} from '../../src/session/terminals/login-shell'

const PID = 42
const RUNNING = new TextEncoder().encode(`${PID} (sh) S 1 ${PID} ${PID} 34816 0`)
/** Longer than the pause between two looks. */
const LATER_MS = 5_000

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

async function settle() {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve()
}

test('nothing reads the process list of a boot that ended between two looks', async () => {
  let reads = 0
  const files = {
    readFile: () => {
      reads++
      return Promise.resolve(RUNNING)
    },
  } as unknown as ProcessFiles
  const over = new AbortController()
  const ended = shellEnded(files, PID, over.signal)
  jest.advanceTimersByTime(LATER_MS)
  await settle()
  const before = reads
  expect(before).toBeGreaterThan(0)

  over.abort()
  jest.advanceTimersByTime(LATER_MS)
  await ended
  expect(reads).toBe(before)
})

test('a read that the end of the boot cut off is not reported', () => {
  const report = spyOn(console, 'error').mockImplementation(() => {})
  const over = new AbortController()
  const error = new Error('Runtime is disposed')
  reportUnread(error, over.signal)
  expect(report).toHaveBeenCalledTimes(1)
  over.abort()
  reportUnread(error, over.signal)
  expect(report).toHaveBeenCalledTimes(1)
  report.mockRestore()
})
