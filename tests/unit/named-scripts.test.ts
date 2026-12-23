import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { WorkerGroup } from '../../src/early/contract'
import { FailedLoad, SystemLoad } from '../../src/session/load'
import { checkNamedScripts } from '../../src/update/load'
import { fakeFetch, markBuiltPage, missingFrom } from './fixtures/built-page'

const origin = 'https://os.example'
const RUNTIME = '/assets/runtime-Co8xfvob.js'
const { document, location } = globalThis

beforeEach(() => {
  Object.assign(globalThis, { document: new EventTarget(), location: { origin } })
  markBuiltPage(SystemLoad.Network, [RUNTIME])
})
afterEach(() => {
  Object.assign(globalThis, { document, location, waffleEarly: undefined })
})

/** Checks a page whose link to each of `failed` did not load, and says what it asked the server. */
async function check(failed: readonly string[], answer: Response) {
  const none = Promise.resolve()
  globalThis.waffleEarly = {
    downloads: new Map(),
    failed: new Set(failed),
    programs: '',
    workers: { [WorkerGroup.Storage]: none, [WorkerGroup.Processes]: none },
    stopWorkers: new AbortController(),
  }
  const asked: string[] = []
  using request = spyOn(globalThis, 'fetch')
  request.mockImplementation(
    fakeFetch(async (url) => {
      asked.push(url)
      return answer
    }),
  )
  const result = await checkNamedScripts(new AbortController().signal).catch(
    (error: unknown) => error,
  )
  return { asked, result }
}

test('a system script that an update removed fails the start before a boot needs it', async () => {
  const { asked, result } = await check([RUNTIME], missingFrom(origin + RUNTIME))
  expect(asked).toEqual([origin + RUNTIME])
  if (!(result instanceof FailedLoad)) throw new Error('The start went on')
  expect(await result.verified).toBe(true)
})

test('a script that is still there leaves the start alone', async () => {
  const { asked, result } = await check([RUNTIME], new Response(null, { status: 200 }))
  expect(asked).toEqual([origin + RUNTIME])
  expect(result).toBeUndefined()
})

test('a start without a failed system script asks the server nothing', async () => {
  const { asked, result } = await check(['/assets/desktop-CpwQ1sOg.js'], new Response())
  expect(asked).toEqual([])
  expect(result).toBeUndefined()
})
