import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { Page, Response } from '@playwright/test'
import {
  extractNavToken,
  formatNavCompletion,
  hasCompletedServerOk,
  navigateWith,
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

function fakeRequest(resourceType: string, url = ABSOLUTE_TARGET, failure: unknown = null) {
  return {
    resourceType: () => resourceType,
    url: () => url,
    failure: () => failure,
  }
}

interface GotoCall {
  readonly url: string
  readonly options: Parameters<Page['goto']>[1]
  readonly startedAt: number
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
}

function createFakePage(options: FakePageOptions): FakePageHarness {
  const emitter = new EventEmitter()
  let currentUrl = options.initialUrl ?? ABOUT_BLANK
  const calls: GotoCall[] = []
  const workers = options.workers ?? []
  const browser =
    options.browserName === null
      ? null
      : { browserType: () => ({ name: () => options.browserName ?? BrowserName.WebKit }) }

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
  }

  const page = {
    url: () => currentUrl,
    workers: () => workers,
    context: () => ({ browser: () => browser }),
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
      calls.push({ url, options: gotoOptions, startedAt: Date.now() })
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

describe('navigateWith Linux WebKit provisional-load stall recovery', () => {
  test('retries once inside the single deadline when server logged completed 200 for this token', async () => {
    const logs: unknown[][] = []
    const ok = fakeResponse()
    let interruptAttempt1: (() => void) | undefined
    const fake = createFakePage({
      onGoto: async (_url, options, attempt, harness) => {
        if (attempt === 1) {
          harness.emit('request', fakeRequest('document'))
          return new Promise<Response | null>((_resolve, reject) => {
            const timer = setTimeout(() => reject(timeoutError(options?.timeout ?? 0)), 500)
            interruptAttempt1 = () => {
              clearTimeout(timer)
              reject(new Error('Navigation interrupted by another navigation'))
            }
          })
        }
        interruptAttempt1?.()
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

  test('enforces one single caller deadline across attempt 1, document probe, and retry', async () => {
    const start = Date.now()
    const callerTimeout = 130
    const probeDelay = 30
    const fake = createFakePage({
      documentState: async () => {
        await new Promise((r) => setTimeout(r, probeDelay))
        return BLANK_DOCUMENT
      },
      onGoto: (_url, options, _attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        return pendingUntilTimeout(options)
      },
    })

    await expect(
      navigateWith(
        fake.page,
        [TARGET_URL, { timeout: callerTimeout }],
        linuxWebKitRuntime({ stallCheckMs: 35, probeTimeoutMs: 50 }),
      ),
    ).rejects.toThrow(/Timeout/)

    const elapsed = Date.now() - start
    expect(fake.calls).toHaveLength(2)
    expect(fake.calls[1]!.options?.timeout).toBeLessThanOrEqual(callerTimeout - 35 - probeDelay + 5)
    expect(elapsed).toBeLessThan(callerTimeout + 60)
  })

  test('falls back to envBrowser when persistent context browser() is null', async () => {
    const ok = fakeResponse()
    const fake = createFakePage({
      browserName: null,
      onGoto: async (_url, options, attempt, harness) => {
        if (attempt === 1) {
          harness.emit('request', fakeRequest('document'))
          return pendingUntilTimeout(options)
        }
        return ok
      },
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
