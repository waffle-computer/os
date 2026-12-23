import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { AssetLoadError, loadWasmFiles } from '../../src/terminal/asset'
import { fakeFetch } from './fixtures/built-page'

const origin = 'https://os.example'
const EMULATOR = '/assets/ghostty-vt-ejKoQTsH.wasm'
const BRIDGE = '/assets/bridge-Bjns5qk7.wasm'
const EMPTY_MODULE = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])
const { location } = globalThis

beforeEach(() => {
  Object.assign(globalThis, { location: new URL(origin) })
})
afterEach(() => {
  Object.assign(globalThis, { location })
})

function wasm(type: string, body: BodyInit = EMPTY_MODULE) {
  return new Response(body, { headers: { 'Content-Type': type } })
}

/** Loads both files, each answered by its entry, and counts the downloads. */
async function load(answers: Record<string, () => Response>) {
  const requests: string[] = []
  using request = spyOn(globalThis, 'fetch')
  request.mockImplementation(
    fakeFetch(async (url) => {
      const path = url.slice(origin.length)
      requests.push(path)
      return answers[path]!()
    }),
  )
  const result = await loadWasmFiles([EMULATOR, BRIDGE]).catch((error: unknown) => error)
  return { requests, result }
}

async function failure(answers: Record<string, () => Response>) {
  const { result } = await load(answers)
  if (!(result instanceof AssetLoadError)) throw new Error('The files loaded')
  return { error: result, missing: await Promise.all(result.failedDownloads) }
}

test.each(['application/wasm', 'application/octet-stream', 'text/plain; charset=utf-8'])(
  'files served as %s compile from one download each',
  async (type) => {
    const { requests, result } = await load({
      [EMULATOR]: () => wasm(type),
      [BRIDGE]: () => wasm(type),
    })
    expect(result).toEqual([expect.any(WebAssembly.Module), expect.any(WebAssembly.Module)])
    expect(requests).toEqual([EMULATOR, BRIDGE])
  },
)

test('every file that did not arrive is named, whichever failed first', async () => {
  const gone = () => new Response(null, { status: 404 })
  const { error, missing } = await failure({ [EMULATOR]: gone, [BRIDGE]: gone })
  expect(error.message).toBe(`Could not load ${origin}${EMULATOR}: HTTP 404`)
  expect(missing).toEqual([origin + EMULATOR, origin + BRIDGE])
})

test.each(['application/wasm', 'application/octet-stream'])(
  'a file that arrived broken as %s keeps its compile error and is not named',
  async (type) => {
    const { error, missing } = await failure({
      [EMULATOR]: () => wasm(type, 'not wasm'),
      [BRIDGE]: () => wasm(type),
    })
    expect(error.cause).toBeInstanceOf(WebAssembly.CompileError)
    expect(error.message).toBe((error.cause as Error).message)
    expect(missing).toEqual([undefined, undefined])
  },
)

test('leaving after one file failed ends the download of the other', async () => {
  const left = new AbortController()
  const ended = Promise.withResolvers<void>()
  using request = spyOn(globalThis, 'fetch')
  request.mockImplementation(
    fakeFetch((url, init) => {
      if (url.endsWith(EMULATOR)) return Promise.resolve(new Response(null, { status: 404 }))
      const { promise, reject } = Promise.withResolvers<Response>()
      init!.signal!.addEventListener('abort', () => {
        ended.resolve()
        reject(init!.signal!.reason)
      })
      return promise
    }),
  )
  const error: unknown = await loadWasmFiles([EMULATOR, BRIDGE], left.signal).catch(
    (cause: unknown) => cause,
  )
  if (!(error instanceof AssetLoadError)) throw new Error('The files loaded')
  left.abort()
  await ended.promise
  // It didn't fail to arrive, so nothing has to look for it.
  expect(await Promise.all(error.failedDownloads)).toEqual([origin + EMULATOR, undefined])
})
