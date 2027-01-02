import { receipt } from './fixtures/receipt'
import { afterEach, expect, test } from 'bun:test'
import { Mode, PYTHON, PYTHON_STDLIB_KEY, type Image, type Unit } from '../../src/session/catalog'
import { digest, encode } from '../../src/session/disk'
import { withPageTurns } from '../../src/session/page-turn'
import { sha256Hex } from '../../scripts/release-pin'
import { buildTar, VALID_ENTRIES } from './fixtures/python-archive'
import { programs } from './fixtures/pending'
import { download, fetchUnit, type RetryPolicy } from '../../src/session/download'

const HTTP_OK = 200
const HTTP_NOT_FOUND = 404
const HTTP_UNAVAILABLE = 503
const ATTEMPTS = 3
const FAST: RetryPolicy = { attempts: ATTEMPTS, stallMs: 100, backoffMs: 10 }
const PATIENT: RetryPolicy = { attempts: ATTEMPTS, stallMs: 1_000, backoffMs: 10 }
const SLOW_BACKOFF: RetryPolicy = { attempts: ATTEMPTS, stallMs: 100, backoffMs: 60_000 }
const BODY = new TextEncoder().encode('payload bytes for the retry contract')
const HALF = BODY.length / 2

type Respond = (attempt: number) => Response

const servers: Bun.Server<undefined>[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop(true)))
})

function serve(respond: Respond) {
  const seen = Promise.withResolvers<void>()
  let requests = 0
  const server = Bun.serve({
    port: 0,
    fetch() {
      requests++
      seen.resolve()
      return respond(requests)
    },
  })
  servers.push(server)
  return { url: server.url.href, requests: () => requests, seen: seen.promise }
}

function full() {
  return new Response(BODY, { status: HTTP_OK })
}

function stalled() {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(BODY.slice(0, HALF))
    },
  })
  return new Response(body, { status: HTTP_OK })
}

function broken() {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(BODY.slice(0, HALF))
      controller.error(new Error('connection reset'))
    },
  })
  return new Response(body, { status: HTTP_OK })
}

const status = (code: number) => () => new Response(null, { status: code })

test.each([
  ['a stalled body', stalled],
  ['a server error', status(HTTP_UNAVAILABLE)],
  ['a connection that fails mid-body', broken],
])('%s is retried and the retry delivers the bytes', async (_, first) => {
  const origin = serve((attempt) => (attempt === 1 ? first() : full()))
  const bytes = await download(origin.url, BODY.length, new AbortController().signal, {
    policy: FAST,
  })
  expect(bytes).toEqual(BODY)
  expect(origin.requests()).toBe(2)
})

test('a blocked thread is not a stall', async () => {
  const worker = new Worker(new URL('./fixtures/slow-origin.ts', import.meta.url))
  const requests = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const listening = Promise.withResolvers<string>()
  worker.onmessage = (event: MessageEvent<string>) => listening.resolve(event.data)
  worker.postMessage({ requests, body: BODY })
  try {
    const url = await listening.promise
    const pending = download(url, BODY.length, new AbortController().signal, { policy: PATIENT })
    while (!Atomics.load(requests, 0)) await Bun.sleep(1)
    Bun.sleepSync(PATIENT.stallMs * 2)
    // Timers that came due during the block run first; only then may the origin answer.
    await Bun.sleep(1)
    worker.postMessage(undefined)
    expect(await pending).toEqual(BODY)
    expect(Atomics.load(requests, 0)).toBe(1)
  } finally {
    worker.terminate()
  }
})

test('attempts are bounded and the last failure surfaces', async () => {
  const origin = serve(status(HTTP_UNAVAILABLE))
  const pending = download(origin.url, BODY.length, new AbortController().signal, { policy: FAST })
  await expect(pending).rejects.toThrow('Download failed (503)')
  expect(origin.requests()).toBe(ATTEMPTS)
})

test.each([
  ['a client error', status(HTTP_NOT_FOUND), BODY.length, 'Download failed (404)'],
  ['a short body', full, BODY.length + 1, 'Download length mismatch'],
  ['a long body', full, BODY.length - 1, 'Download length mismatch'],
])('%s is not retried', async (_, respond, length, message) => {
  const origin = serve(respond)
  const pending = download(origin.url, length, new AbortController().signal, { policy: FAST })
  await expect(pending).rejects.toThrow(message)
  expect(origin.requests()).toBe(1)
})

test('a digest mismatch on a complete body is not retried', async () => {
  const origin = serve(full)
  const name = 'probe'
  const output = { bytes: BODY.length, sha256: '0'.repeat(64) }
  const unit = {
    name,
    family: name,
    base: false,
    file: { path: '/usr/bin/' + name, mode: Mode.Executable, ...output },
    links: [],
    payloads: [],
    receipt: receipt(output),
  } satisfies Unit
  const image = { urls: { [name]: origin.url } } as Partial<Image> as Image
  expect(await digest(BODY)).not.toBe(unit.file.sha256)
  const pending = fetchUnit(image, unit, new AbortController().signal)
  await expect(pending).rejects.toThrow('Digest mismatch')
  expect(origin.requests()).toBe(1)
})

test('aborting during an attempt stops at once without another attempt', async () => {
  const origin = serve(stalled)
  const stop = new AbortController()
  const reason = new Error('reset')
  const policy: RetryPolicy = { attempts: ATTEMPTS, stallMs: 60_000, backoffMs: 10 }
  const pending = download(origin.url, BODY.length, stop.signal, { policy })
  await origin.seen
  stop.abort(reason)
  await expect(pending).rejects.toBe(reason)
  await Bun.sleep(FAST.stallMs)
  expect(origin.requests()).toBe(1)
})

test('aborting during backoff stops at once without another attempt', async () => {
  const origin = serve(status(HTTP_UNAVAILABLE))
  const stop = new AbortController()
  const reason = new Error('reset')
  const pending = download(origin.url, BODY.length, stop.signal, { policy: SLOW_BACKOFF })
  await origin.seen
  await Bun.sleep(FAST.stallMs)
  stop.abort(reason)
  await expect(pending).rejects.toBe(reason)
  expect(origin.requests()).toBe(1)
})

test('an already aborted signal never requests', async () => {
  const origin = serve(full)
  const reason = new Error('reset')
  const pending = download(origin.url, BODY.length, AbortSignal.abort(reason), { policy: FAST })
  await expect(pending).rejects.toBe(reason)
  expect(origin.requests()).toBe(0)
})

test('verification keeps every library record and its bytes in archive order across turns', async () => {
  const extra = Array.from(
    { length: 600 },
    (_, i) => [`usr/local/lib/python3.15/item${i}.py`, `value = ${i}\n`] as const,
  )
  const entries = VALID_ENTRIES.concat(extra)
  const { compressed, descriptor } = buildTar(entries)
  const origin = serve(() => new Response(compressed.slice()))
  const { platform } = programs(PYTHON)
  const image = {
    ...platform.image,
    payloads: { [PYTHON_STDLIB_KEY]: { ...descriptor, url: origin.url } },
  }
  const result = await fetchUnit(image, image.units[0]!, new AbortController().signal, [
    PYTHON_STDLIB_KEY,
  ])
  const expected = entries.map(([name, contents]) => {
    const data = encode(contents)
    return {
      path: '/' + name,
      mode: Mode.Data,
      bytes: data.length,
      sha256: sha256Hex(data),
      payload: PYTHON_STDLIB_KEY,
    }
  })
  expect(result.payloads?.[0]?.files).toEqual(expected)
  expect(result.payloads?.[0]?.members).toEqual(
    new Map(entries.map(([name, data]) => ['/' + name, encode(data)])),
  )
  expect(origin.requests()).toBe(1)
})

test('cancellation during a pending page turn stops before another member', async () => {
  const stop = new AbortController()
  const reason = new Error('shutdown')
  const work = withPageTurns(stop.signal, async (next) => {
    const pending = next()
    stop.abort(reason)
    await pending
    throw new Error('resumed cancelled work')
  })
  await expect(work).rejects.toBe(reason)
})
