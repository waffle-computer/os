import { describe, expect, mock, spyOn, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { Page, Response, Route } from '@playwright/test'
import {
  extractNavToken,
  formatNavCompletion,
  hasCompletedServerOk,
  navigateWith,
  registerSingleRequestOrigin,
  trackDocumentRoutes,
  type NavigateRuntime,
} from '../e2e/navigation'

const ABOUT_BLANK = 'about:blank'
const PREVIEW_ORIGIN = 'http://127.0.0.1:4173'
const TARGET_URL = '/?shell=desktop'
const ABSOLUTE_TARGET = `${PREVIEW_ORIGIN}${TARGET_URL}`
const TOKEN = '0123456789abcdef0123456789abcdef'
const OTHER_TOKEN = 'fedcba9876543210fedcba9876543210'
const HTTP_OK = 200
const STALL_CHECK_MS = 40
const PROBE_TIMEOUT_MS = 35
const CALLER_TIMEOUT_MS = 160

const BrowserName = {
  Chromium: 'chromium',
  Firefox: 'firefox',
  WebKit: 'webkit',
} as const

interface FakeDocumentState {
  readonly url: string
  readonly readyState: string
  readonly controller?: string
  readonly navigation: readonly unknown[]
  readonly resources: readonly unknown[]
}

const BLANK_DOCUMENT: FakeDocumentState = {
  url: ABOUT_BLANK,
  readyState: 'complete',
  navigation: [],
  resources: [],
}

function timeoutError(ms: number): Error {
  const error = new Error(`page.goto: Timeout ${ms}ms exceeded.`)
  error.name = 'TimeoutError'
  return error
}

function fakeResponse(status = HTTP_OK, url = ABSOLUTE_TARGET): Response {
  return { status: () => status, url: () => url } as unknown as Response
}

function fakeRequest(
  resourceType: string,
  url = ABSOLUTE_TARGET,
  failure: unknown = null,
  headers: Record<string, string> = {},
) {
  return {
    resourceType: () => resourceType,
    url: () => url,
    failure: () => failure,
    headers: () => headers,
  }
}

interface GotoCall {
  readonly url: string
  readonly options: Parameters<Page['goto']>[1]
}

interface FakePageOptions {
  readonly browserName?: string | null
  readonly initialUrl?: string
  readonly workers?: readonly { url(): string }[]
  readonly documentState?: () => Promise<FakeDocumentState>
  readonly onGoto: (
    url: string,
    options: Parameters<Page['goto']>[1],
    attempt: number,
    harness: FakePageHarness,
  ) => Promise<Response | null>
}

interface FakePageHarness {
  readonly page: Page
  readonly calls: GotoCall[]
  setUrl(url: string): void
  emit(event: string, payload?: unknown): void
  listenerCount(event: string): number
  triggerRoute(resourceType: string, headers?: Record<string, string>): Promise<void>
  registeredRouteCount(): number
}

function createFakePage(options: FakePageOptions): FakePageHarness {
  const emitter = new EventEmitter()
  let currentUrl = options.initialUrl ?? ABOUT_BLANK
  const calls: GotoCall[] = []
  const workers = options.workers ?? []
  const routes: Parameters<Page['route']>[1][] = []
  const browser =
    options.browserName === null
      ? null
      : { browserType: () => ({ name: () => options.browserName ?? BrowserName.WebKit }) }
  const context = {
    browser: () => browser,
    route: async () => {},
    unroute: async () => {},
  }

  const harness: FakePageHarness = {
    page: undefined as unknown as Page,
    calls,
    setUrl(url: string) {
      currentUrl = url
    },
    emit(event: string, payload?: unknown) {
      emitter.emit(event, payload)
    },
    listenerCount(event: string) {
      return emitter.listenerCount(event)
    },
    async triggerRoute(resourceType: string, headers: Record<string, string> = {}) {
      const request = fakeRequest(resourceType, ABSOLUTE_TARGET, null, headers)
      const route = { request: () => request } as unknown as Route
      for (const handler of routes) await handler(route, request as never)
    },
    registeredRouteCount() {
      return routes.length
    },
  }

  const page = {
    url: () => currentUrl,
    workers: () => workers,
    context: () => context,
    route: async (url: Parameters<Page['route']>[0], handler: Parameters<Page['route']>[1]) => {
      routes.push(handler)
      const dispose = () => page.unroute(url, handler)
      return { dispose, [Symbol.asyncDispose]: dispose }
    },
    unroute: async (_url: unknown, handler?: Parameters<Page['route']>[1]) => {
      if (!handler) {
        routes.length = 0
        return
      }
      const index = routes.indexOf(handler)
      if (index >= 0) routes.splice(index, 1)
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      emitter.on(event, listener)
      return page
    },
    off(event: string, listener: (...args: unknown[]) => void) {
      emitter.off(event, listener)
      return page
    },
    evaluate: () =>
      options.documentState ? options.documentState() : Promise.resolve(BLANK_DOCUMENT),
    goto: (url: string, gotoOptions?: Parameters<Page['goto']>[1]) => {
      calls.push({ url, options: gotoOptions })
      return options.onGoto(url, gotoOptions, calls.length, harness)
    },
  } as unknown as Page

  return { ...harness, page }
}

function serverOkLines(token = TOKEN, path = TARGET_URL, status: number | string = HTTP_OK) {
  return [formatNavCompletion(Date.now(), 1, status, path, token).trimEnd()]
}

function pendingUntilTimeout(options: Parameters<Page['goto']>[1]) {
  const ms = options?.timeout ?? CALLER_TIMEOUT_MS
  return new Promise<Response | null>((_resolve, reject) => {
    setTimeout(() => reject(timeoutError(ms)), ms)
  })
}

function createInterruptibleAttempt(timeoutMs: number) {
  let interrupt: (() => void) | undefined
  const promise = new Promise<Response | null>((_resolve, reject) => {
    const timer = setTimeout(() => reject(timeoutError(timeoutMs)), 500)
    interrupt = () => {
      clearTimeout(timer)
      reject(new Error('Navigation interrupted by another navigation'))
    }
  })
  return { promise, interrupt: () => interrupt?.() }
}

function linuxWebKitRuntime(overrides: NavigateRuntime = {}): NavigateRuntime {
  return {
    platform: 'linux',
    envBrowser: BrowserName.WebKit,
    previewOrigin: PREVIEW_ORIGIN,
    trace: false,
    defaultTimeoutMs: CALLER_TIMEOUT_MS,
    stallCheckMs: STALL_CHECK_MS,
    probeTimeoutMs: PROBE_TIMEOUT_MS,
    createToken: () => TOKEN,
    readPreview: () => serverOkLines(),
    log: () => {},
    ...overrides,
  }
}

const PROXY = 'http://127.0.0.1:44625'
const DOCUMENT = PROXY + '/?shell=console&file=a.b+c'

test('a stateful WebKit first load falls through once for the exact document and keeps its options', async () => {
  const ok = fakeResponse(HTTP_OK, DOCUMENT)
  const fake = createFakePage({
    onGoto: async () => {
      expect(fake.registeredRouteCount()).toBe(1)
      return ok
    },
  })
  using route = spyOn(fake.page, 'route')
  const unregister = registerSingleRequestOrigin(PROXY)
  const url = DOCUMENT + '#home'
  const options = { waitUntil: 'commit', timeout: CALLER_TIMEOUT_MS } as const
  try {
    expect(await navigateWith(fake.page, [url, options], linuxWebKitRuntime())).toBe(ok)
  } finally {
    unregister()
  }
  expect(fake.calls).toEqual([{ url, options }])
  expect(fake.registeredRouteCount()).toBe(0)
  const [pattern, handler, settings] = route.mock.calls[0]!
  if (!(pattern instanceof RegExp)) throw new Error('Expected an exact server-side URL matcher')
  expect(pattern.test(DOCUMENT)).toBe(true)
  expect(pattern.test(DOCUMENT.replace('a.b', 'axb'))).toBe(false)
  expect(pattern.test(DOCUMENT + '&extra')).toBe(false)
  expect(settings).toBeUndefined()
  const fallback = mock(async () => {})
  await handler({ fallback } as unknown as Route, fakeRequest('document', DOCUMENT) as never)
  expect(fallback).toHaveBeenCalledTimes(1)
})

test('a failed proxy navigation rejects once, removes its route and releases the origin', async () => {
  const failure = timeoutError(CALLER_TIMEOUT_MS)
  const fake = createFakePage({ onGoto: async () => Promise.reject(failure) })
  using route = spyOn(fake.page, 'route')
  const unregister = registerSingleRequestOrigin(PROXY)
  const load = () => navigateWith(fake.page, [DOCUMENT], linuxWebKitRuntime())
  try {
    await expect(load()).rejects.toBe(failure)
  } finally {
    unregister()
  }
  expect(fake.calls).toHaveLength(1)
  expect(fake.registeredRouteCount()).toBe(0)
  await expect(load()).rejects.toBe(failure)
  expect(route).toHaveBeenCalledTimes(1)
})

test('proxy routing is confined to the initial Linux WebKit page and the registered origin', async () => {
  const unregister = registerSingleRequestOrigin(PROXY)
  try {
    await expectUnrouted({ browserName: BrowserName.Chromium })
    await expectUnrouted({ browserName: BrowserName.Firefox })
    await expectUnrouted({ initialUrl: DOCUMENT })
    await expectUnrouted({}, { platform: 'darwin' })
    await expectUnrouted({}, {}, 'http://127.0.0.1:44626/')
  } finally {
    unregister()
  }
})

async function expectUnrouted(
  page: Omit<FakePageOptions, 'onGoto'>,
  runtime: NavigateRuntime = {},
  url = DOCUMENT,
) {
  const fake = createFakePage({ ...page, onGoto: async () => null })
  using route = spyOn(fake.page, 'route')
  await navigateWith(fake.page, [url], linuxWebKitRuntime(runtime))
  expect(route).not.toHaveBeenCalled()
  expect(fake.calls).toHaveLength(1)
}

describe('preview navigation token helpers', () => {
  test('extracts tokens from synthetic same-origin referers and validates server 200 lines', () => {
    expect(extractNavToken(`${PREVIEW_ORIGIN}/__waffle-e2e-nav/${TOKEN}`)).toBe(TOKEN)
    expect(extractNavToken(`${PREVIEW_ORIGIN}/?shell=desktop`)).toBeUndefined()
    expect(extractNavToken('not-a-url')).toBeUndefined()
    expect(extractNavToken(`${PREVIEW_ORIGIN}/__waffle-e2e-nav/INVALID!`)).toBeUndefined()

    const line = formatNavCompletion(1000, 7, HTTP_OK, TARGET_URL, TOKEN).trimEnd()
    expect(hasCompletedServerOk([line], TARGET_URL, TOKEN)).toBe(true)
    expect(hasCompletedServerOk([line], TARGET_URL, OTHER_TOKEN)).toBe(false)
    expect(hasCompletedServerOk([line], '/?shell=console', TOKEN)).toBe(false)
    expect(hasCompletedServerOk(serverOkLines(TOKEN, TARGET_URL, 304), TARGET_URL, TOKEN)).toBe(
      false,
    )
    expect(
      hasCompletedServerOk(serverOkLines(TOKEN, TARGET_URL, 'aborted'), TARGET_URL, TOKEN),
    ).toBe(false)
    expect(hasCompletedServerOk('ENOENT', TARGET_URL, TOKEN)).toBe(false)
  })
})

function clockDeadlineGoto(
  _url: string,
  options: Parameters<Page['goto']>[1],
  attempt: number,
  harness: FakePageHarness,
): Promise<Response | null> {
  if (attempt === 1) {
    harness.emit('request', fakeRequest('document'))
    return pendingUntilTimeout(options)
  }
  return Promise.reject(timeoutError(options?.timeout ?? 0))
}

function stalledFirstGoto(ok: Response) {
  return (
    _url: string,
    options: Parameters<Page['goto']>[1],
    attempt: number,
    harness: FakePageHarness,
  ): Promise<Response | null> => {
    if (attempt !== 1) return Promise.resolve(ok)
    harness.emit('request', fakeRequest('document'))
    return pendingUntilTimeout(options)
  }
}

function subresourceRouteGoto(ok: Response) {
  return async (
    _url: string,
    options: Parameters<Page['goto']>[1],
    attempt: number,
    harness: FakePageHarness,
  ): Promise<Response | null> => {
    if (attempt !== 1) return ok
    harness.emit('request', fakeRequest('document'))
    await harness.triggerRoute('script')
    return pendingUntilTimeout(options)
  }
}

async function runClockDeadlineCase(steps: {
  readonly startClock: number
  readonly callerTimeout: number
  readonly stallAdvance: number
  readonly probeAdvance: number
  readonly logAdvance: number
}) {
  let clock = steps.startClock
  const fake = createFakePage({
    documentState: async () => {
      clock += steps.probeAdvance
      return BLANK_DOCUMENT
    },
    onGoto: clockDeadlineGoto,
  })

  await expect(
    navigateWith(
      fake.page,
      [TARGET_URL, { timeout: steps.callerTimeout }],
      linuxWebKitRuntime({
        stallCheckMs: 25,
        probeTimeoutMs: 50,
        now: () => clock,
        readPreview: () => {
          clock += steps.stallAdvance
          return serverOkLines()
        },
        log: () => {
          clock += steps.logAdvance
        },
      }),
    ),
  ).rejects.toThrow(/Timeout/)

  return fake.calls
}

describe('navigateWith Linux WebKit provisional-load stall recovery', () => {
  test('retries once inside the single deadline when server logged completed 200 for this token', async () => {
    const logs: unknown[][] = []
    const ok = fakeResponse()
    let pending: ReturnType<typeof createInterruptibleAttempt> | undefined
    const fake = createFakePage({
      onGoto: async (_url, options, attempt, harness) => {
        if (attempt === 1) {
          harness.emit('request', fakeRequest('document'))
          pending = createInterruptibleAttempt(options?.timeout ?? CALLER_TIMEOUT_MS)
          return pending.promise
        }
        pending?.interrupt()
        harness.setUrl(ABSOLUTE_TARGET)
        return ok
      },
    })

    const result = await navigateWith(
      fake.page,
      [TARGET_URL, { waitUntil: 'load' }],
      linuxWebKitRuntime({ log: (...args) => logs.push(args) }),
    )

    expect(result).toBe(ok)
    expect(fake.calls).toHaveLength(2)
    expect(fake.calls[0]!.options?.referer).toBe(`${PREVIEW_ORIGIN}/__waffle-e2e-nav/${TOKEN}`)
    expect(fake.calls[0]!.options?.timeout).toBeLessThanOrEqual(CALLER_TIMEOUT_MS)
    expect(fake.calls[0]!.options?.timeout).toBeGreaterThan(STALL_CHECK_MS)
    expect(fake.calls[1]!.options?.referer).toBeUndefined()
    expect(fake.calls[1]!.options?.waitUntil).toBe('load')
    expect(fake.calls[1]!.options?.timeout).toBeLessThan(CALLER_TIMEOUT_MS)
    expect(fake.calls[1]!.options?.timeout).toBeGreaterThan(0)
    expect(logs).toHaveLength(1)
    expect(logs[0]![0]).toBe('Retrying stalled Linux WebKit provisional navigation once')
    expect(fake.listenerCount('request')).toBe(0)
    expect(fake.listenerCount('response')).toBe(0)
  })

  test('never cuts short a healthy slow load that receives a response before stallCheckMs', async () => {
    const ok = fakeResponse()
    const fake = createFakePage({
      onGoto: async (_url, _options, _attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        await new Promise((r) => setTimeout(r, 15))
        harness.emit('response', ok)
        await new Promise((r) => setTimeout(r, STALL_CHECK_MS + 35))
        harness.setUrl(ABSOLUTE_TARGET)
        return ok
      },
    })

    const result = await navigateWith(fake.page, [TARGET_URL], linuxWebKitRuntime())
    expect(result).toBe(ok)
    expect(fake.calls).toHaveLength(1)
    expect(fake.listenerCount('request')).toBe(0)
  })

  test('fails closed without retry on hung server, unreadable log, or concurrent worker 200', async () => {
    for (const readPreview of [
      () => [],
      () => 'Error: ENOENT',
      () => serverOkLines(OTHER_TOKEN),
      () => serverOkLines(TOKEN, '/?shell=console'),
      () => serverOkLines(TOKEN, TARGET_URL, 'aborted'),
      () => serverOkLines(TOKEN, TARGET_URL, 304),
    ]) {
      const fake = createFakePage({
        onGoto: (_url, options, _attempt, harness) => {
          harness.emit('request', fakeRequest('document'))
          return pendingUntilTimeout(options)
        },
      })

      await expect(
        navigateWith(fake.page, [TARGET_URL], linuxWebKitRuntime({ readPreview })),
      ).rejects.toThrow(/Timeout/)
      expect(fake.calls).toHaveLength(1)
    }
  })

  test('deducts probe and diagnostic logging deterministically from the single caller deadline', async () => {
    const calls = await runClockDeadlineCase({
      startClock: 1_000,
      callerTimeout: 100,
      stallAdvance: 30,
      probeAdvance: 25,
      logAdvance: 10,
    })

    expect(calls).toHaveLength(2)
    expect(calls[0]!.options?.timeout).toBe(100)
    expect(calls[1]!.options?.timeout).toBe(35)
  })

  test('refuses to dispatch retry when diagnostic logging exhausts the remaining deadline', async () => {
    const calls = await runClockDeadlineCase({
      startClock: 2_000,
      callerTimeout: 100,
      stallAdvance: 30,
      probeAdvance: 55,
      logAdvance: 15,
    })

    expect(calls).toHaveLength(1)
  })

  test('trackDocumentRoutes blocks recovery on intercepted document loads but allows subresource routes', async () => {
    const fakeDoc = createFakePage({
      onGoto: (_url, options, _attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        void harness.triggerRoute('document', { referer: options?.referer ?? '' })
        return pendingUntilTimeout(options)
      },
    })
    trackDocumentRoutes(fakeDoc.page)
    const docHandler = () => {}
    await fakeDoc.page.route('/', docHandler)
    await expect(navigateWith(fakeDoc.page, [TARGET_URL], linuxWebKitRuntime())).rejects.toThrow(
      /Timeout/,
    )
    expect(fakeDoc.calls).toHaveLength(1)
    await fakeDoc.page.unroute('/', docHandler)
    expect(fakeDoc.registeredRouteCount()).toBe(0)

    const ok = fakeResponse()
    const fakeSub = createFakePage({ onGoto: subresourceRouteGoto(ok) })
    trackDocumentRoutes(fakeSub.page)
    await fakeSub.page.route('**/*.js', () => {})
    const result = await navigateWith(fakeSub.page, [TARGET_URL], linuxWebKitRuntime())
    expect(result).toBe(ok)
    expect(fakeSub.calls).toHaveLength(2)
  })

  test('falls back to envBrowser when persistent context browser() is null', async () => {
    const ok = fakeResponse()
    const fake = createFakePage({
      browserName: null,
      onGoto: stalledFirstGoto(ok),
    })

    const result = await navigateWith(fake.page, [TARGET_URL], linuxWebKitRuntime())
    expect(result).toBe(ok)
    expect(fake.calls).toHaveLength(2)
  })

  test('does not retry when URL changed, document committed, probe froze, or error is non-timeout', async () => {
    const moved = createFakePage({
      onGoto: (_url, options, _attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        harness.setUrl(ABSOLUTE_TARGET)
        return pendingUntilTimeout(options)
      },
    })
    await expect(navigateWith(moved.page, [TARGET_URL], linuxWebKitRuntime())).rejects.toThrow(
      /Timeout/,
    )
    expect(moved.calls).toHaveLength(1)

    const committed = createFakePage({
      documentState: async () => ({ ...BLANK_DOCUMENT, navigation: [{ name: ABSOLUTE_TARGET }] }),
      onGoto: (_url, options, _attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        return pendingUntilTimeout(options)
      },
    })
    await expect(navigateWith(committed.page, [TARGET_URL], linuxWebKitRuntime())).rejects.toThrow(
      /Timeout/,
    )
    expect(committed.calls).toHaveLength(1)

    const frozen = createFakePage({
      documentState: () => new Promise<FakeDocumentState>(() => {}),
      onGoto: (_url, options, _attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        return pendingUntilTimeout(options)
      },
    })
    await expect(navigateWith(frozen.page, [TARGET_URL], linuxWebKitRuntime())).rejects.toThrow(
      /Timeout/,
    )
    expect(frozen.calls).toHaveLength(1)

    const networkErr = new Error('page.goto: net::ERR_CONNECTION_REFUSED')
    const failed = createFakePage({
      onGoto: async (_url, _options, _attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        throw networkErr
      },
    })
    await expect(navigateWith(failed.page, [TARGET_URL], linuxWebKitRuntime())).rejects.toBe(
      networkErr,
    )
    expect(failed.calls).toHaveLength(1)
  })

  test('does not retry on non-WebKit, non-Linux, non-blank, foreign origin, caller referer, or short timeout', async () => {
    const err = timeoutError(STALL_CHECK_MS)
    const cases: readonly {
      readonly fake: FakePageHarness
      readonly args: Parameters<Page['goto']>
      readonly runtime?: NavigateRuntime
    }[] = [
      {
        fake: createFakePage({
          browserName: BrowserName.Chromium,
          onGoto: async () => {
            throw err
          },
        }),
        args: [TARGET_URL],
      },
      {
        fake: createFakePage({
          onGoto: async () => {
            throw err
          },
        }),
        args: [TARGET_URL],
        runtime: { platform: 'darwin' },
      },
      {
        fake: createFakePage({
          initialUrl: ABSOLUTE_TARGET,
          onGoto: async () => {
            throw err
          },
        }),
        args: [TARGET_URL],
      },
      {
        fake: createFakePage({
          onGoto: async () => {
            throw err
          },
        }),
        args: ['http://127.0.0.1:9999/?shell=desktop'],
      },
      {
        fake: createFakePage({
          onGoto: async () => {
            throw err
          },
        }),
        args: [TARGET_URL, { referer: `${PREVIEW_ORIGIN}/existing` }],
      },
      {
        fake: createFakePage({
          onGoto: async () => {
            throw err
          },
        }),
        args: [TARGET_URL, { timeout: STALL_CHECK_MS }],
      },
      {
        fake: createFakePage({
          onGoto: async () => {
            throw err
          },
        }),
        args: [ABOUT_BLANK],
      },
    ]

    for (const item of cases) {
      await expect(
        navigateWith(item.fake.page, item.args, linuxWebKitRuntime(item.runtime)),
      ).rejects.toBe(err)
      expect(item.fake.calls).toHaveLength(1)
    }
  })

  test('does not retry when workers exist, no document request fired, or failed/subresource events occurred', async () => {
    const withWorker = createFakePage({
      workers: [{ url: () => `${PREVIEW_ORIGIN}/assets/worker.js` }],
      onGoto: (_url, options, _attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        return pendingUntilTimeout(options)
      },
    })
    await expect(navigateWith(withWorker.page, [TARGET_URL], linuxWebKitRuntime())).rejects.toThrow(
      /Timeout/,
    )
    expect(withWorker.calls).toHaveLength(1)

    const quiet = createFakePage({
      onGoto: (_url, options) => pendingUntilTimeout(options),
    })
    await expect(navigateWith(quiet.page, [TARGET_URL], linuxWebKitRuntime())).rejects.toThrow(
      /Timeout/,
    )
    expect(quiet.calls).toHaveLength(1)

    const withFailure = createFakePage({
      onGoto: (_url, options, _attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        harness.emit(
          'requestfailed',
          fakeRequest('document', ABSOLUTE_TARGET, { errorText: 'aborted' }),
        )
        return pendingUntilTimeout(options)
      },
    })
    await expect(
      navigateWith(withFailure.page, [TARGET_URL], linuxWebKitRuntime()),
    ).rejects.toThrow(/Timeout/)
    expect(withFailure.calls).toHaveLength(1)

    const withSubresource = createFakePage({
      onGoto: (_url, options, _attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        harness.emit('request', fakeRequest('script', `${PREVIEW_ORIGIN}/assets/index.js`))
        return pendingUntilTimeout(options)
      },
    })
    await expect(
      navigateWith(withSubresource.page, [TARGET_URL], linuxWebKitRuntime()),
    ).rejects.toThrow(/Timeout/)
    expect(withSubresource.calls).toHaveLength(1)
  })
})
