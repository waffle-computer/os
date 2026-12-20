import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { Page, Response } from '@playwright/test'
import { navigateWith, type NavigateRuntime } from '../e2e/navigation'

const ABOUT_BLANK = 'about:blank'
const TARGET_URL = '/?shell=desktop'
const ABSOLUTE_TARGET = 'http://127.0.0.1:4173/?shell=desktop'
const HTTP_OK = 200
const STALL_TIMEOUT_MS = 50
const PROBE_TIMEOUT_MS = 40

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

function timeoutError(ms = STALL_TIMEOUT_MS): Error {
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
  readonly calls: { readonly url: string; readonly options: Parameters<Page['goto']>[1] }[]
  setUrl(url: string): void
  emit(event: string, payload?: unknown): void
  listenerCount(event: string): number
}

function createFakePage(options: FakePageOptions): FakePageHarness {
  const emitter = new EventEmitter()
  let currentUrl = options.initialUrl ?? ABOUT_BLANK
  const calls: { readonly url: string; readonly options: Parameters<Page['goto']>[1] }[] = []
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
      calls.push({ url, options: gotoOptions })
      return options.onGoto(url, gotoOptions, calls.length, harness)
    },
  } as unknown as Page

  return { ...harness, page }
}

function linuxWebKitRuntime(overrides: NavigateRuntime = {}): NavigateRuntime {
  return {
    platform: 'linux',
    envBrowser: BrowserName.WebKit,
    trace: false,
    stallTimeoutMs: STALL_TIMEOUT_MS,
    probeTimeoutMs: PROBE_TIMEOUT_MS,
    log: () => {},
    ...overrides,
  }
}

describe('navigateWith Linux WebKit provisional-load stall recovery', () => {
  test('retries once and succeeds when initial about:blank navigation stalls with only a document request', async () => {
    const logs: unknown[][] = []
    const ok = fakeResponse()
    const fake = createFakePage({
      onGoto: async (_url, _options, attempt, harness) => {
        if (attempt === 1) {
          harness.emit('request', fakeRequest('document'))
          throw timeoutError()
        }
        harness.setUrl(ABSOLUTE_TARGET)
        return ok
      },
    })

    const result = await navigateWith(
      fake.page,
      [TARGET_URL, { waitUntil: 'load' }],
      linuxWebKitRuntime({
        trace: true,
        readPreview: () => ['1 0 /?shell=desktop', '2 0 200'],
        log: (...args) => logs.push(args),
      }),
    )

    expect(result).toBe(ok)
    expect(fake.calls).toEqual([
      { url: TARGET_URL, options: { waitUntil: 'load', timeout: STALL_TIMEOUT_MS } },
      { url: TARGET_URL, options: { waitUntil: 'load' } },
    ])
    expect(logs).toHaveLength(1)
    expect(logs[0]![0]).toBe('Retrying stalled Linux WebKit provisional navigation once')
    expect(String(logs[0]![1])).toContain('1 0 /?shell=desktop')
    expect(fake.listenerCount('request')).toBe(0)
    expect(fake.listenerCount('response')).toBe(0)
  })

  test('falls back to envBrowser when persistent context browser() is null', async () => {
    const ok = fakeResponse()
    const fake = createFakePage({
      browserName: null,
      onGoto: async (_url, _options, attempt, harness) => {
        if (attempt === 1) {
          harness.emit('request', fakeRequest('document'))
          throw timeoutError()
        }
        return ok
      },
    })

    const result = await navigateWith(fake.page, [TARGET_URL], linuxWebKitRuntime())
    expect(result).toBe(ok)
    expect(fake.calls).toHaveLength(2)
  })

  test('does not retry when a response already arrived before timeout', async () => {
    const err = timeoutError()
    const fake = createFakePage({
      onGoto: async (_url, _options, _attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        harness.emit('response', fakeResponse())
        throw err
      },
    })

    await expect(navigateWith(fake.page, [TARGET_URL], linuxWebKitRuntime())).rejects.toBe(err)
    expect(fake.calls).toHaveLength(1)
  })

  test('does not retry when page URL moved off about:blank', async () => {
    const err = timeoutError()
    const fake = createFakePage({
      onGoto: async (_url, _options, _attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        harness.setUrl(ABSOLUTE_TARGET)
        throw err
      },
    })

    await expect(navigateWith(fake.page, [TARGET_URL], linuxWebKitRuntime())).rejects.toBe(err)
    expect(fake.calls).toHaveLength(1)
  })

  test('does not retry when documentState reports a committed navigation entry or probe times out', async () => {
    const err = timeoutError()
    const committed = createFakePage({
      documentState: async () => ({ ...BLANK_DOCUMENT, navigation: [{ name: ABSOLUTE_TARGET }] }),
      onGoto: async (_url, _options, _attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        throw err
      },
    })
    await expect(navigateWith(committed.page, [TARGET_URL], linuxWebKitRuntime())).rejects.toBe(err)
    expect(committed.calls).toHaveLength(1)

    const frozen = createFakePage({
      documentState: () => new Promise<FakeDocumentState>(() => {}),
      onGoto: async (_url, _options, _attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        throw err
      },
    })
    await expect(navigateWith(frozen.page, [TARGET_URL], linuxWebKitRuntime())).rejects.toBe(err)
    expect(frozen.calls).toHaveLength(1)
  })

  test('does not retry on non-timeout errors or when no document request was emitted', async () => {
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

    const noRequestErr = timeoutError()
    const quiet = createFakePage({
      onGoto: async () => {
        throw noRequestErr
      },
    })
    await expect(navigateWith(quiet.page, [TARGET_URL], linuxWebKitRuntime())).rejects.toBe(
      noRequestErr,
    )
    expect(quiet.calls).toHaveLength(1)
  })

  test('throws without a third attempt if the single retry also times out', async () => {
    const secondErr = timeoutError(60_000)
    const fake = createFakePage({
      onGoto: async (_url, _options, attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        throw attempt === 1 ? timeoutError() : secondErr
      },
    })

    await expect(navigateWith(fake.page, [TARGET_URL], linuxWebKitRuntime())).rejects.toBe(
      secondErr,
    )
    expect(fake.calls).toHaveLength(2)
  })

  test('does not retry on non-WebKit browsers, non-Linux platforms, non-blank pages, or short caller timeouts', async () => {
    const err = timeoutError()
    const chromium = createFakePage({
      browserName: BrowserName.Chromium,
      onGoto: async (_url, _options, _attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        throw err
      },
    })
    await expect(navigateWith(chromium.page, [TARGET_URL], linuxWebKitRuntime())).rejects.toBe(err)
    expect(chromium.calls).toHaveLength(1)
    expect(chromium.calls[0]!.options).toBeUndefined()

    const macWebKit = createFakePage({
      onGoto: async (_url, _options, _attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        throw err
      },
    })
    await expect(
      navigateWith(macWebKit.page, [TARGET_URL], linuxWebKitRuntime({ platform: 'darwin' })),
    ).rejects.toBe(err)
    expect(macWebKit.calls).toHaveLength(1)

    const nonBlank = createFakePage({
      initialUrl: ABSOLUTE_TARGET,
      onGoto: async (_url, _options, _attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        throw err
      },
    })
    await expect(navigateWith(nonBlank.page, [TARGET_URL], linuxWebKitRuntime())).rejects.toBe(err)
    expect(nonBlank.calls).toHaveLength(1)

    const shortTimeout = createFakePage({
      onGoto: async (_url, _options, _attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        throw err
      },
    })
    await expect(
      navigateWith(shortTimeout.page, [TARGET_URL, { timeout: 10 }], linuxWebKitRuntime()),
    ).rejects.toBe(err)
    expect(shortTimeout.calls).toEqual([{ url: TARGET_URL, options: { timeout: 10 } }])

    const toBlank = createFakePage({
      onGoto: async (_url, _options, _attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        throw err
      },
    })
    await expect(navigateWith(toBlank.page, [ABOUT_BLANK], linuxWebKitRuntime())).rejects.toBe(err)
    expect(toBlank.calls).toHaveLength(1)
  })

  test('does not retry when workers exist or non-document/lifecycle/failure events occurred', async () => {
    const err = timeoutError()
    const withWorker = createFakePage({
      workers: [{ url: () => 'http://127.0.0.1:4173/assets/worker.js' }],
      onGoto: async (_url, _options, _attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        throw err
      },
    })
    await expect(navigateWith(withWorker.page, [TARGET_URL], linuxWebKitRuntime())).rejects.toBe(
      err,
    )
    expect(withWorker.calls).toHaveLength(1)

    const withFailure = createFakePage({
      onGoto: async (_url, _options, _attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        harness.emit(
          'requestfailed',
          fakeRequest('document', ABSOLUTE_TARGET, { errorText: 'aborted' }),
        )
        throw err
      },
    })
    await expect(navigateWith(withFailure.page, [TARGET_URL], linuxWebKitRuntime())).rejects.toBe(
      err,
    )
    expect(withFailure.calls).toHaveLength(1)

    const withSubresource = createFakePage({
      onGoto: async (_url, _options, _attempt, harness) => {
        harness.emit('request', fakeRequest('document'))
        harness.emit('request', fakeRequest('script', 'http://127.0.0.1:4173/assets/index.js'))
        throw err
      },
    })
    await expect(
      navigateWith(withSubresource.page, [TARGET_URL], linuxWebKitRuntime()),
    ).rejects.toBe(err)
    expect(withSubresource.calls).toHaveLength(1)
  })
})
