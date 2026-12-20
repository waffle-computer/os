import { createServer, request as forward, type OutgoingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, type Page } from '@playwright/test'
import { screen, submit } from './console'
import { current, open, test, WorkspaceProfile } from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })

const BAD_GATEWAY = 502
const COMMAND_WORKER = /^\/assets\/preview1-worker-[^/]+\.js$/
/** Bash forks, then the child runs the program. Each is a new Worker. */
const WORKERS_PER_COMMAND = 2
/** Schemes that reach the network; `blob:` and `data:` loads stay in memory. */
const NETWORK_PROTOCOLS = new Set(['http:', 'https:'])

interface RecordingServer extends AsyncDisposable {
  readonly origin: string
  /** Paths in arrival order. A request the browser answers from its cache never arrives. */
  readonly arrived: string[]
}

/**
 * Stands in front of the preview server and records every request that reaches it. `override`
 * replaces response headers, such as a host's own cache policy.
 */
async function recordRequests(
  target: string,
  override: OutgoingHttpHeaders = {},
): Promise<RecordingServer> {
  const arrived: string[] = []
  const server = createServer((request, response) => {
    const path = request.url ?? '/'
    arrived.push(path)
    const upstream = forward(
      new URL(path, target),
      { method: request.method, headers: request.headers },
      (reply) => {
        response.writeHead(reply.statusCode ?? BAD_GATEWAY, { ...reply.headers, ...override })
        reply.pipe(response)
      },
    )
    upstream.on('error', () => response.destroy())
    request.pipe(upstream)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    origin: `http://127.0.0.1:${port}`,
    arrived,
    async [Symbol.asyncDispose]() {
      const closed = new Promise((resolve) => server.close(resolve))
      server.closeAllConnections()
      await closed
    },
  }
}

/**
 * Waits until every program is on disk: an install can load more of the page's own code. One that
 * failed shows its reason here.
 */
async function installed(page: Page) {
  const session = await current(page)
  const progress = () =>
    session.evaluate(async (s) => ({
      pending: (await s.status()).pending,
      failures: s
        .listPrograms()
        .filter(({ state }) => state.reason !== undefined)
        .map(({ name, state }) => ({ name, reason: state.reason })),
    }))
  await expect.poll(progress, { timeout: 120_000 }).toEqual({ pending: 0, failures: [] })
}

/** Runs `clear` and waits for the next prompt below `marker`, the only line left on screen. */
async function clear(page: Page, marker: string) {
  await submit(page, `clear && echo ${marker}`)
  await expect.poll(() => screen(page)).toMatch(new RegExp(`^${marker}\\n[^\\n]*~ \\$$`))
}

test('a repeated external command makes no network requests', async ({ page, baseURL }) => {
  test.setTimeout(180_000)
  await using server = await recordRequests(baseURL!)
  await open(page, server.origin)
  await installed(page)
  expect(server.arrived).toContainEqual(expect.stringMatching(COMMAND_WORKER))

  await clear(page, 'first')
  const before = server.arrived.length
  // Programs come from another origin, which the recording server does not see. WebKit also
  // reports in-memory `blob:` loads, such as a cursor image, which never reach the network.
  const elsewhere: string[] = []
  page.on('request', (request) => {
    const { protocol } = new URL(request.url())
    if (!NETWORK_PROTOCOLS.has(protocol)) return
    if (!request.url().startsWith(server.origin)) elsewhere.push(request.url())
  })
  await clear(page, 'second')
  expect(server.arrived.slice(before)).toEqual([])
  expect(elsewhere).toEqual([])
})

// The shell's first fork also captures its memory, which must not load a file of its own.
test('without an HTTP cache, each Worker of a command loads one file', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(180_000)
  await using server = await recordRequests(baseURL!, { 'cache-control': 'no-store' })
  await open(page, server.origin)
  await installed(page)
  const oneFileEach = Array.from({ length: WORKERS_PER_COMMAND }, () =>
    expect.stringMatching(COMMAND_WORKER),
  )

  for (const marker of ['first', 'second']) {
    const before = server.arrived.length
    await clear(page, marker)
    expect(server.arrived.slice(before)).toEqual(oneFileEach)
  }
})
