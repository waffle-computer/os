import { afterEach, beforeEach, expect, jest, spyOn, test } from 'bun:test'
import { PageLoad } from '../../scripts/update-contract'
import { FailedLoad } from '../../src/session/load'
import { AssetLoadError } from '../../src/terminal/asset'
import { requiredLoad } from '../../src/update/load'
import { CHECK_LIMIT_MS, DEADLINE_MS } from '../../src/update/verify'
import { fakeFetch, markBuiltPage, missingFrom } from './fixtures/built-page'

const origin = 'https://os.example'
const file = '/assets/ghostty-vt-ejKoQTsH.wasm'
const original = {
  document: globalThis.document,
  window: globalThis.window,
  location: globalThis.location,
}

beforeEach(() => {
  Object.assign(globalThis, {
    document: new EventTarget(),
    window: new EventTarget(),
    location: { origin },
  })
  markBuiltPage(PageLoad.Console, [file])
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
  const owner = new AbortController()
  const reply = Promise.withResolvers<Response>()
  const checks: (AbortSignal | null | undefined)[] = []
  using request = spyOn(globalThis, 'fetch')
  request.mockImplementation(
    fakeFetch((_url, init) => {
      checks.push(init.signal)
      return reply.promise
    }),
  )
  const error = new AssetLoadError(new Error('HTTP 404'), [Promise.resolve(origin + file)])
  const failure = await requiredLoad(
    PageLoad.Console,
    () => Promise.reject(error),
    owner.signal,
  ).catch((cause: unknown) => cause)
  if (!(failure instanceof FailedLoad)) throw new Error('The load was not checked')
  expect(failure.error).toBe(error)
  await settle()
  expect(checks).toHaveLength(1)
  const answers: { verified?: boolean; late?: boolean } = {}
  void failure.verified.then((answer) => (answers.verified = answer))
  void failure.late.then((answer) => (answers.late = answer))
  return {
    answers,
    owner,
    failure,
    check: checks[0],
    answer: () => reply.resolve(missingFrom(origin + file)),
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
  const { answers, answer, check } = await slowCheck()
  jest.advanceTimersByTime(CHECK_LIMIT_MS)
  await settle()
  expect(answers).toEqual({ verified: false, late: false })
  expect(check?.aborted).toBe(true)
  answer()
  await settle()
  expect(answers).toEqual({ verified: false, late: false })
})

test.each(['owner', 'failure'] as const)('the %s cancels a running check', async (who) => {
  const { answers, owner, failure, check } = await slowCheck()
  expect(check?.aborted).toBe(false)
  if (who === 'owner') owner.abort()
  else failure.stop()
  await settle()
  expect(check?.aborted).toBe(true)
  expect(answers).toEqual({ verified: false, late: false })
  expect(jest.getTimerCount()).toBe(0)
})

test('a kernel script error needs a confirmed same-origin build change', async () => {
  using request = spyOn(globalThis, 'fetch')
  request.mockImplementation(fakeFetch(async (url) => missingFrom(url)))
  const signal = new AbortController().signal
  const error = Object.assign(new Error('Missing kernel script'), {
    url: origin + '/assets/machine-AbCdEf12.js',
  })
  const failure = requiredLoad.file(error, signal)
  expect(failure?.error).toBe(error)
  expect(await failure?.verified).toBe(true)
  error.url = 'https://elsewhere.example/assets/machine-AbCdEf12.js'
  expect(requiredLoad.file(error, signal)).toBeUndefined()
  expect(request).toHaveBeenCalledTimes(1)
})
