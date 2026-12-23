import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { BOOT_WORKERS } from '../../scripts/update-contract'
import { checkWorkers } from '../../src/update/workers'
import { fakeFetch, markBuiltPage, missingFrom } from './fixtures/built-page'

const origin = 'https://os.example'
const support = '/assets/support-ejKoQTsH.js'
const kernel = '/assets/fs-worker-DZcKyC8Q.js'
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
      if (status[path] === undefined)
        return new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
        })
      if (status[path] === 404) return Promise.resolve(missingFrom(url))
      const reply = new Response(null, { status: status[path] })
      return Promise.resolve(Object.defineProperty(reply, 'url', { value: url }))
    }),
  )
  return { asked, signals, [Symbol.dispose]: () => request.mockRestore() }
}

test('one missing Worker proves the update without the other answers', async () => {
  using server = serve({ [kernel]: 404 })
  expect(await checkWorkers(new AbortController().signal)).toBe(true)
  expect(server.asked).toEqual([`HEAD ${support}`, `HEAD ${kernel}`])
  expect(server.signals.every((signal) => signal.aborted)).toBe(true)
})

test.each([200, 502])('Workers that all answer %i prove nothing', async (status) => {
  using server = serve({ [support]: status, [kernel]: status })
  expect(await checkWorkers(new AbortController().signal)).toBe(false)
  expect(server.asked).toHaveLength(2)
})

test('its owner ends the check and its requests', async () => {
  using server = serve({})
  const owner = new AbortController()
  const checking = checkWorkers(owner.signal)
  owner.abort()
  expect(await checking).toBe(false)
  expect(server.signals.every((signal) => signal.aborted)).toBe(true)
})

test('a page without a build asks for nothing, even if it lists Workers', async () => {
  using server = serve({ [support]: 404, [kernel]: 404 })
  markBuiltPage(BOOT_WORKERS, [support, kernel], null)
  expect(await checkWorkers(new AbortController().signal)).toBe(false)
  expect(server.asked).toEqual([])
})

test('a build that lists no Workers asks for nothing', async () => {
  using server = serve({})
  markBuiltPage(BOOT_WORKERS, [])
  expect(await checkWorkers(new AbortController().signal)).toBe(false)
  expect(server.asked).toEqual([])
})
