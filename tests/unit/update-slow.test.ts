import { afterEach, beforeEach, expect, jest, spyOn, test } from 'bun:test'
import { BUILD_HEADER, BUILD_META } from '../../scripts/preview-contract'
import { META_PREFIX, PageLoad } from '../../scripts/update-contract'
import { FailedLoad } from '../../src/session/load'
import { AssetLoadError } from '../../src/terminal/asset'
import { requiredLoad } from '../../src/update/load'
import { CHECK_LIMIT_MS, DEADLINE_MS } from '../../src/update/verify'

const origin = 'https://os.example'
const file = '/assets/ghostty-vt-ejKoQTsH.wasm'
const page = {
  [BUILD_META]: 'a'.repeat(64),
  [META_PREFIX + PageLoad.Console]: file,
}
const original = {
  document: globalThis.document,
  window: globalThis.window,
  location: globalThis.location,
}

/** The two tags that a built page carries, and nothing else of a document. */
function markers(selector: string) {
  const entry = Object.entries(page).find(([name]) => selector === `meta[name="${name}"]`)
  return entry ? [{ content: entry[1] }] : []
}

beforeEach(() => {
  Object.assign(globalThis, {
    document: {
      querySelectorAll: markers,
      querySelector: (selector: string) => markers(selector)[0] ?? null,
    },
    window: new EventTarget(),
    location: { origin },
  })
  jest.useFakeTimers()
})

afterEach(() => {
  jest.useRealTimers()
  Object.assign(globalThis, original)
})

async function settle() {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve()
}

/** The console fails on its missing file, and the server takes its time over the check. */
async function slowCheck() {
  const reply = Promise.withResolvers<Response>()
  const request = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(() => reply.promise, { preconnect: () => {} }),
  )
  const error = new AssetLoadError(origin + file, new Error('HTTP 404'))
  const failure = await requiredLoad(PageLoad.Console, () => Promise.reject(error)).catch(
    (cause: unknown) => cause,
  )
  if (!(failure instanceof FailedLoad)) throw new Error('The load was not checked')
  expect(failure.error).toBe(error)
  expect(request).toHaveBeenCalledTimes(1)
  request.mockRestore()
  const answers: { verified?: boolean; late?: boolean } = {}
  void failure.verified.then((answer) => (answers.verified = answer))
  void failure.late.then((answer) => (answers.late = answer))
  return {
    answers,
    answer() {
      const response = new Response(null, {
        status: 404,
        headers: { [BUILD_HEADER]: 'b'.repeat(64) },
      })
      Object.defineProperty(response, 'url', { value: origin + file })
      reply.resolve(response)
    },
  }
}

test('a slow check stops holding the failure back and can still prove the update', async () => {
  const { answers, answer } = await slowCheck()
  jest.advanceTimersByTime(DEADLINE_MS - 1)
  await settle()
  expect(answers).toEqual({})
  jest.advanceTimersByTime(1)
  await settle()
  expect(answers).toEqual({ verified: false })
  answer()
  await settle()
  expect(answers).toEqual({ verified: false, late: true })
  expect(jest.getTimerCount()).toBe(0)
})

test('a check that never ends is given up', async () => {
  const { answers, answer } = await slowCheck()
  jest.advanceTimersByTime(CHECK_LIMIT_MS)
  await settle()
  expect(answers).toEqual({ verified: false, late: false })
  answer()
  await settle()
  expect(answers).toEqual({ verified: false, late: false })
})
