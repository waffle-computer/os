import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { BOOT_WORKERS } from '../../scripts/update-contract'
import { checkWorkers } from '../../src/update/workers'
import { fakeFetch, markBuiltPage, missingFrom } from './fixtures/built-page'

const origin = 'https://os.example'
const support = '/assets/support-ejKoQTsH.js'
const kernel = '/assets/fs-worker-DZcKyC8Q.js'
const error = new Error('The module worker could not start.')
const original = { document: globalThis.document, location: globalThis.location }

beforeEach(() => {
  Object.assign(globalThis, { document: new EventTarget(), location: { origin } })
  markBuiltPage(BOOT_WORKERS, [support, kernel])
})

afterEach(() => {
  Object.assign(globalThis, original)
})

/** The server answers `status` for each Worker, or never where it has none. */
function serve(status: Record<string, number>) {
  const asked: string[] = []
  const signals: AbortSignal[] = []
  const request = spyOn(globalThis, 'fetch')
  request.mockImplementation(
    fakeFetch((url, init) => {
      const path = url.slice(origin.length)
      asked.push(`${init.method} ${path}`)
      if (init.signal) signals.push(init.signal)
      if (status[path] === undefined) return new Promise(() => {})
      if (status[path] === 404) return Promise.resolve(missingFrom(url))
      const reply = new Response(null, { status: status[path] })
      return Promise.resolve(Object.defineProperty(reply, 'url', { value: url }))
    }),
  )
  return { asked, signals, [Symbol.dispose]: () => request.mockRestore() }
}

test('one missing Worker proves the update without the other answers', async () => {
  using server = serve({ [kernel]: 404 })
  const load = checkWorkers(error)!
  expect(load.error).toBe(error)
  expect(await load.verified).toBe(true)
  expect(server.asked).toEqual([`HEAD ${support}`, `HEAD ${kernel}`])
  expect(server.signals.every((signal) => signal.aborted)).toBe(true)
})

test.each([200, 502])('Workers that all answer %i prove nothing', async (status) => {
  using server = serve({ [support]: status, [kernel]: status })
  const load = checkWorkers(error)!
  expect(await load.verified).toBe(false)
  expect(await load.late).toBe(false)
  expect(server.asked).toHaveLength(2)
})

test('the start that failed ends its check', async () => {
  using server = serve({})
  const owner = new AbortController()
  const load = checkWorkers(error, owner.signal)!
  owner.abort()
  expect(await load.late).toBe(false)
  expect(server.signals.every((signal) => signal.aborted)).toBe(true)
})

test('a page without a build has nothing to check', () => {
  markBuiltPage(BOOT_WORKERS, [])
  expect(checkWorkers(error)).toBeUndefined()
})
