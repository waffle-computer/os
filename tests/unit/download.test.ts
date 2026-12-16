import type { PreparedReceipt } from '@waffle-os/runtime/programs'
import { afterEach, expect, test } from 'bun:test'
import { Mode, type Image, type Unit } from '../../src/session/catalog'
import { digest } from '../../src/session/disk'
import { download, fetchUnit, type RetryPolicy } from '../../src/session/download'

const HTTP_OK = 200
const HTTP_NOT_FOUND = 404
const HTTP_UNAVAILABLE = 503
const ATTEMPTS = 3
const FAST: RetryPolicy = { attempts: ATTEMPTS, stallMs: 100, backoffMs: 10 }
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
const once = (first: () => Response) => (attempt: number) => (attempt === 1 ? first() : full())

test('a stalled body is retried and the retry delivers the bytes', async () => {
  const origin = serve(once(stalled))
  const bytes = await download(origin.url, BODY.length, new AbortController().signal, FAST)
  expect(bytes).toEqual(BODY)
  expect(origin.requests()).toBe(2)
})

test('a server error is retried', async () => {
  const origin = serve(once(status(HTTP_UNAVAILABLE)))
  const bytes = await download(origin.url, BODY.length, new AbortController().signal, FAST)
  expect(bytes).toEqual(BODY)
  expect(origin.requests()).toBe(2)
})

test('a connection that fails mid-body is retried', async () => {
  const origin = serve(once(broken))
  const bytes = await download(origin.url, BODY.length, new AbortController().signal, FAST)
  expect(bytes).toEqual(BODY)
  expect(origin.requests()).toBe(2)
})

test('attempts are bounded and the last failure surfaces', async () => {
  const origin = serve(status(HTTP_UNAVAILABLE))
  const pending = download(origin.url, BODY.length, new AbortController().signal, FAST)
  await expect(pending).rejects.toThrow('Download failed (503)')
  expect(origin.requests()).toBe(ATTEMPTS)
})

test('a client error is not retried', async () => {
  const origin = serve(status(HTTP_NOT_FOUND))
  const pending = download(origin.url, BODY.length, new AbortController().signal, FAST)
  await expect(pending).rejects.toThrow('Download failed (404)')
  expect(origin.requests()).toBe(1)
})

test('a short body is a length mismatch and is not retried', async () => {
  const origin = serve(full)
  const pending = download(origin.url, BODY.length + 1, new AbortController().signal, FAST)
  await expect(pending).rejects.toThrow('Download length mismatch')
  expect(origin.requests()).toBe(1)
})

test('a long body is a length mismatch and is not retried', async () => {
  const origin = serve(full)
  const pending = download(origin.url, BODY.length - 1, new AbortController().signal, FAST)
  await expect(pending).rejects.toThrow('Download length mismatch')
  expect(origin.requests()).toBe(1)
})

test('a digest mismatch on a complete body is not retried', async () => {
  const origin = serve(full)
  const name = 'probe'
  const unit = {
    name,
    family: name,
    base: false,
    file: { path: '/usr/bin/' + name, mode: Mode.Executable, bytes: BODY.length, sha256: '0' },
    links: [],
    receipt: {} as PreparedReceipt,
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
  const pending = download(origin.url, BODY.length, stop.signal, policy)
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
  const pending = download(origin.url, BODY.length, stop.signal, SLOW_BACKOFF)
  await origin.seen
  await Bun.sleep(FAST.stallMs)
  stop.abort(reason)
  await expect(pending).rejects.toBe(reason)
  expect(origin.requests()).toBe(1)
})

test('an already aborted signal never requests', async () => {
  const origin = serve(full)
  const reason = new Error('reset')
  const pending = download(origin.url, BODY.length, AbortSignal.abort(reason), FAST)
  await expect(pending).rejects.toBe(reason)
  expect(origin.requests()).toBe(0)
})
