import type { Page, Request, Response } from '@playwright/test'
import { readFileSync } from 'node:fs'

export const previewLog = 'test-results/webkit-preview.log'
export const traceLoads = process.env.CI && process.env.BROWSER === 'webkit'

const ABOUT_BLANK = 'about:blank'
const REPORT_AFTER_MS = 20_000
const PROVISIONAL_STALL_TIMEOUT_MS = 15_000
const DOCUMENT_PROBE_TIMEOUT_MS = 2_000
const TIMEOUT_ERROR_NAME = 'TimeoutError'
const TIMEOUT_MESSAGE_RE = /Timeout \d+ms exceeded/i

const Platform = {
  Linux: 'linux',
} as const

const BrowserEngine = {
  WebKit: 'webkit',
} as const

const ResourceType = {
  Document: 'document',
} as const

const EventKind = {
  Request: 'request',
  Response: 'response',
  Finished: 'finished',
  Failed: 'failed',
  Load: 'load',
  DomContentLoaded: 'domcontentloaded',
} as const

type EventKindValue = (typeof EventKind)[keyof typeof EventKind]

interface ObservedEvent {
  readonly time: number
  readonly kind: EventKindValue
  readonly detail?: unknown
  readonly url?: string
}

interface DocumentState {
  readonly url: string
  readonly readyState: string
  readonly controller: string | undefined
  readonly navigation: readonly unknown[]
  readonly resources: readonly {
    readonly name: string
    readonly startTime: number
    readonly duration: number
  }[]
}

export interface NavigateRuntime {
  readonly platform?: NodeJS.Platform
  readonly envBrowser?: string
  readonly trace?: boolean
  readonly reportAfterMs?: number
  readonly stallTimeoutMs?: number
  readonly probeTimeoutMs?: number
  readonly readPreview?: (start: number) => readonly string[] | string
  readonly log?: (...args: unknown[]) => void
}

function previewSince(start: number): string[] | string {
  try {
    return readFileSync(previewLog, 'utf8')
      .split('\n')
      .filter((line) => Number.parseInt(line, 10) >= start)
  } catch (error) {
    return String(error)
  }
}

function documentState(): DocumentState {
  return {
    url: location.href,
    readyState: document.readyState,
    controller: navigator.serviceWorker?.controller?.scriptURL,
    navigation: performance.getEntriesByType('navigation').map((entry) => entry.toJSON()),
    resources: performance.getEntriesByType('resource').map(({ name, startTime, duration }) => ({
      name: new URL(name).pathname,
      startTime,
      duration,
    })),
  }
}

function formatEvent(event: ObservedEvent): unknown[] {
  if (event.kind === EventKind.Load || event.kind === EventKind.DomContentLoaded) {
    return [event.time, event.kind]
  }
  if (event.kind === EventKind.Request || event.kind === EventKind.Response) {
    return [event.time, event.detail, event.url]
  }
  if (event.kind === EventKind.Failed) return [event.time, event.kind, event.detail, event.url]
  return [event.time, event.kind, event.url]
}

function observe(page: Page) {
  const events: ObservedEvent[] = []
  const request = (r: Request) =>
    events.push({
      time: Date.now(),
      kind: EventKind.Request,
      detail: r.resourceType(),
      url: r.url(),
    })
  const response = (r: Response) =>
    events.push({ time: Date.now(), kind: EventKind.Response, detail: r.status(), url: r.url() })
  const finished = (r: Request) =>
    events.push({ time: Date.now(), kind: EventKind.Finished, url: r.url() })
  const failed = (r: Request) =>
    events.push({ time: Date.now(), kind: EventKind.Failed, detail: r.failure(), url: r.url() })
  const loaded = () => events.push({ time: Date.now(), kind: EventKind.Load })
  const interactive = () => events.push({ time: Date.now(), kind: EventKind.DomContentLoaded })
  page.on('request', request).on('response', response)
  page.on('requestfinished', finished).on('requestfailed', failed)
  page.on('load', loaded).on('domcontentloaded', interactive)
  return {
    events,
    stop() {
      page.off('request', request).off('response', response)
      page.off('requestfinished', finished).off('requestfailed', failed)
      page.off('load', loaded).off('domcontentloaded', interactive)
    },
  }
}

function isLinuxWebKit(page: Page, platform: NodeJS.Platform, envBrowser?: string): boolean {
  if (platform !== Platform.Linux) return false
  const browserName = page.context().browser()?.browserType().name()
  if (browserName) return browserName === BrowserEngine.WebKit
  return envBrowser === BrowserEngine.WebKit
}

function canRecoverProvisionalStall(
  page: Page,
  target: string,
  options: Parameters<Page['goto']>[1],
  stallTimeoutMs: number,
  platform: NodeJS.Platform,
  envBrowser?: string,
): boolean {
  if (!isLinuxWebKit(page, platform, envBrowser)) return false
  if (page.url() !== ABOUT_BLANK || target === ABOUT_BLANK) return false
  return options?.timeout === undefined || options.timeout > stallTimeoutMs
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === TIMEOUT_ERROR_NAME || TIMEOUT_MESSAGE_RE.test(error.message)
}

function onlyDocumentRequests(events: readonly ObservedEvent[]): boolean {
  if (events.length === 0) return false
  return events.every(
    (event) => event.kind === EventKind.Request && event.detail === ResourceType.Document,
  )
}

async function probeDocumentState(
  page: Page,
  timeoutMs: number,
): Promise<DocumentState | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const probe = page.evaluate(documentState).catch(() => undefined)
  try {
    return await Promise.race([
      probe,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function isProvisionalSwapStall(
  page: Page,
  events: readonly ObservedEvent[],
  probeTimeoutMs: number,
): Promise<DocumentState | undefined> {
  if (page.url() !== ABOUT_BLANK) return undefined
  if (page.workers().length > 0) return undefined
  if (!onlyDocumentRequests(events)) return undefined
  const state = await probeDocumentState(page, probeTimeoutMs)
  if (!state) return undefined
  if (state.url !== ABOUT_BLANK || state.navigation.length > 0) return undefined
  return state
}

interface AttemptOptions {
  readonly trace: boolean
  readonly reportAfterMs: number
  readonly readPreview: (start: number) => readonly string[] | string
  readonly log: (...args: unknown[]) => void
}

async function runAttempt(
  page: Page,
  args: Parameters<Page['goto']>,
  options: AttemptOptions,
): Promise<Awaited<ReturnType<Page['goto']>>> {
  if (!options.trace) return page.goto(...args)
  const [target] = args
  const start = Date.now()
  const { events, stop } = observe(page)
  const timer = setTimeout(() => {
    const preview = options.readPreview(start)
    const workers = page.workers().map((worker) => worker.url())
    const snapshot = {
      start,
      target,
      url: page.url(),
      events: events.map(formatEvent),
      workers,
      preview,
    }
    options.log('Pending navigation', JSON.stringify(snapshot))
    void page.evaluate(documentState).then(
      (state) => options.log('Document state', JSON.stringify(state)),
      (error: unknown) => options.log('Document probe failed', String(error)),
    )
  }, options.reportAfterMs)
  try {
    return await page.goto(...args)
  } finally {
    clearTimeout(timer)
    stop()
  }
}

/**
 * Navigates `page` and recovers once from Linux WebKit's upstream COOP provisional-load stall
 * where the first navigation from `about:blank` emits only a `document` request and times out
 * with zero responses, workers, or committed navigation entries.
 */
export async function navigateWith(
  page: Page,
  args: Parameters<Page['goto']>,
  runtime: NavigateRuntime = {},
): Promise<Awaited<ReturnType<Page['goto']>>> {
  const platform = runtime.platform ?? process.platform
  const envBrowser = runtime.envBrowser ?? process.env.BROWSER
  const trace = runtime.trace ?? Boolean(traceLoads)
  const reportAfterMs = runtime.reportAfterMs ?? REPORT_AFTER_MS
  const stallTimeoutMs = runtime.stallTimeoutMs ?? PROVISIONAL_STALL_TIMEOUT_MS
  const probeTimeoutMs = runtime.probeTimeoutMs ?? DOCUMENT_PROBE_TIMEOUT_MS
  const readPreview = runtime.readPreview ?? previewSince
  const log = runtime.log ?? console.log
  const attemptOptions: AttemptOptions = { trace, reportAfterMs, readPreview, log }

  const [target, gotoOptions] = args
  if (
    !canRecoverProvisionalStall(page, target, gotoOptions, stallTimeoutMs, platform, envBrowser)
  ) {
    return runAttempt(page, args, attemptOptions)
  }

  const start = Date.now()
  const { events, stop } = observe(page)
  let firstError: unknown
  try {
    return await page.goto(target, { ...gotoOptions, timeout: stallTimeoutMs })
  } catch (error) {
    firstError = error
  } finally {
    stop()
  }

  if (!isTimeoutError(firstError)) throw firstError
  const state = await isProvisionalSwapStall(page, events, probeTimeoutMs)
  if (!state) throw firstError

  const diagnostic = {
    target,
    elapsedMs: Date.now() - start,
    events: events.map(formatEvent),
    document: state,
    ...(trace ? { preview: readPreview(start) } : {}),
  }
  log('Retrying stalled Linux WebKit provisional navigation once', JSON.stringify(diagnostic))
  return runAttempt(page, args, attemptOptions)
}

/** Log from the test process first. A frozen document may never answer evaluate. */
export function navigate(page: Page, ...args: Parameters<Page['goto']>) {
  return navigateWith(page, args)
}
