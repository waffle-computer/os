import type { BrowserContext, Page, Request, Response, Route } from '@playwright/test'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { ShellModeValue } from '../../src/shell-mode'
import { SHELL_QUERY_PARAM } from '../../src/ui/shell/mode'

export const previewLog = 'test-results/webkit-preview.log'
export const traceLoads = process.env.CI && process.env.BROWSER === 'webkit'

const ABOUT_BLANK = 'about:blank'
const HTTP_OK = 200
const DEFAULT_GOTO_TIMEOUT_MS = 30_000
const REPORT_AFTER_MS = 20_000
const STALL_CHECK_MS = 15_000
const DOCUMENT_PROBE_TIMEOUT_MS = 2_000
const NAV_TOKEN_BYTES = 16
const NAV_TOKEN_PATH = '/__waffle-e2e-nav/'
const NAV_TOKEN_RE = /^[0-9a-f]+$/
const NAV_COMPLETION_RE = /^(\d+) (\d+) (\S+) (\S+) nav=([0-9a-f]+)$/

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
type GotoResult = Awaited<ReturnType<Page['goto']>>
type RouteHandler = Parameters<Page['route']>[1]
type RouteTarget = Pick<Page, 'route' | 'unroute'>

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
  readonly previewOrigin?: string
  readonly trace?: boolean
  readonly defaultTimeoutMs?: number
  readonly reportAfterMs?: number
  readonly stallCheckMs?: number
  readonly probeTimeoutMs?: number
  readonly now?: () => number
  readonly readPreview?: (start: number) => readonly string[] | string
  readonly createToken?: () => string
  readonly log?: (...args: unknown[]) => void
}

const trackedRouteTargets = new WeakSet<object>()
const documentInterceptions = new WeakMap<object, number>()
const interceptedTokens = new Set<string>()
const wrappedHandlers = new WeakMap<object, WeakMap<object, RouteHandler>>()
const singleRequestOrigins = new Set<string>()

/** Stateful test servers count each document GET, so a navigation must never be replayed. */
export function registerSingleRequestOrigin(origin: string) {
  singleRequestOrigins.add(origin)
  return () => singleRequestOrigins.delete(origin)
}

function initialDocumentRoute(target: string): RegExp | undefined {
  const url = URL.parse(target)
  if (!url || !singleRequestOrigins.has(url.origin)) return
  url.hash = ''
  return new RegExp(`^${RegExp.escape(url.href)}$`)
}

function handlersFor(target: object): WeakMap<object, RouteHandler> {
  let map = wrappedHandlers.get(target)
  if (!map) {
    map = new WeakMap<object, RouteHandler>()
    wrappedHandlers.set(target, map)
  }
  return map
}

function recordDocumentInterception(target: object, route: Route): void {
  const request = route.request()
  if (request.resourceType() !== ResourceType.Document) return
  documentInterceptions.set(target, (documentInterceptions.get(target) ?? 0) + 1)
  const token = extractNavToken(request.headers().referer)
  if (token) interceptedTokens.add(token)
}

function wrapRouteHandler(target: object, handler: RouteHandler): RouteHandler {
  const map = handlersFor(target)
  const existing = map.get(handler)
  if (existing) return existing
  const wrapped: RouteHandler = (route, request) => {
    recordDocumentInterception(target, route)
    return handler(route, request)
  }
  map.set(handler, wrapped)
  return wrapped
}

function patchRouteTarget(target: RouteTarget): void {
  if (trackedRouteTargets.has(target)) return
  trackedRouteTargets.add(target)
  const originalRoute = target.route.bind(target)
  const originalUnroute = target.unroute.bind(target)
  target.route = (url, handler, options) =>
    originalRoute(url, wrapRouteHandler(target, handler), options)
  target.unroute = (url, handler) =>
    originalUnroute(url, handler ? (handlersFor(target).get(handler) ?? handler) : undefined)
}

function isBrowserContext(target: Page | BrowserContext): target is BrowserContext {
  return 'pages' in target && typeof target.pages === 'function'
}

/**
 * Tracks `page.route()` and `context.route()` handlers that intercept `document` requests so
 * stalled-navigation recovery fails closed whenever a test intercepts the document load (including
 * handlers that call `route.fetch()` and hold fulfillment).
 */
export function trackDocumentRoutes(target: Page | BrowserContext): void {
  patchRouteTarget(target)
  if (!isBrowserContext(target)) return
  for (const page of target.pages()) patchRouteTarget(page)
  target.on('page', (page) => patchRouteTarget(page))
}

interface InterceptSnapshot {
  readonly pageCount: number
  readonly contextCount: number
  readonly token: string
}

function snapshotInterceptions(page: Page, token: string): InterceptSnapshot {
  return {
    pageCount: documentInterceptions.get(page) ?? 0,
    contextCount: documentInterceptions.get(page.context()) ?? 0,
    token,
  }
}

function wasDocumentIntercepted(page: Page, snapshot: InterceptSnapshot): boolean {
  if (interceptedTokens.has(snapshot.token)) return true
  if ((documentInterceptions.get(page) ?? 0) > snapshot.pageCount) return true
  return (documentInterceptions.get(page.context()) ?? 0) > snapshot.contextCount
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

function defaultPreviewOrigin(): string | undefined {
  const port = process.env.PREVIEW_PORT
  return port ? `http://127.0.0.1:${port}` : undefined
}

function defaultToken(): string {
  return randomBytes(NAV_TOKEN_BYTES).toString('hex')
}

export function extractNavToken(referer: string | undefined): string | undefined {
  if (!referer) return undefined
  let pathname: string
  try {
    pathname = new URL(referer).pathname
  } catch {
    return undefined
  }
  if (!pathname.startsWith(NAV_TOKEN_PATH)) return undefined
  const token = pathname.slice(NAV_TOKEN_PATH.length)
  return NAV_TOKEN_RE.test(token) ? token : undefined
}

export function formatNavCompletion(
  time: number,
  id: number,
  result: number | string,
  url: string,
  token: string,
): string {
  return `${time} ${id} ${result} ${url} nav=${token}\n`
}

export function hasCompletedServerOk(
  lines: readonly string[] | string,
  targetPath: string,
  token: string,
): boolean {
  if (typeof lines === 'string') return false
  const okStatus = String(HTTP_OK)
  for (const line of lines) {
    const match = NAV_COMPLETION_RE.exec(line)
    if (!match) continue
    if (match[3] === okStatus && match[4] === targetPath && match[5] === token) return true
  }
  return false
}

function resolvePreviewTarget(
  target: string,
  previewOrigin: string | undefined,
): string | undefined {
  if (!previewOrigin || target === ABOUT_BLANK) return undefined
  let parsed: URL
  try {
    parsed = new URL(target, previewOrigin)
  } catch {
    return undefined
  }
  if (parsed.origin !== previewOrigin) return undefined
  return `${parsed.pathname}${parsed.search}`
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

function observe(page: Page, now: () => number, onProgress?: () => void) {
  const events: ObservedEvent[] = []
  const noteProgress = () => onProgress?.()
  const request = (r: Request) => {
    const resourceType = r.resourceType()
    events.push({ time: now(), kind: EventKind.Request, detail: resourceType, url: r.url() })
    if (resourceType !== ResourceType.Document) noteProgress()
  }
  const response = (r: Response) => {
    events.push({ time: now(), kind: EventKind.Response, detail: r.status(), url: r.url() })
    noteProgress()
  }
  const finished = (r: Request) => {
    events.push({ time: now(), kind: EventKind.Finished, url: r.url() })
    noteProgress()
  }
  const failed = (r: Request) => {
    events.push({ time: now(), kind: EventKind.Failed, detail: r.failure(), url: r.url() })
    noteProgress()
  }
  const loaded = () => {
    events.push({ time: now(), kind: EventKind.Load })
    noteProgress()
  }
  const interactive = () => {
    events.push({ time: now(), kind: EventKind.DomContentLoaded })
    noteProgress()
  }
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

function onlyDocumentRequests(events: readonly ObservedEvent[]): boolean {
  if (events.length === 0) return false
  return events.every(
    (event) => event.kind === EventKind.Request && event.detail === ResourceType.Document,
  )
}

function isStalledOnClient(page: Page, events: readonly ObservedEvent[]): boolean {
  return page.url() === ABOUT_BLANK && page.workers().length === 0 && onlyDocumentRequests(events)
}

async function probeDocumentState(
  page: Page,
  timeoutMs: number,
): Promise<DocumentState | undefined> {
  if (timeoutMs <= 0) return undefined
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

interface AttemptOptions {
  readonly trace: boolean
  readonly reportAfterMs: number
  readonly now: () => number
  readonly readPreview: (start: number) => readonly string[] | string
  readonly log: (...args: unknown[]) => void
}

function armPendingReport(
  page: Page,
  target: string,
  start: number,
  events: readonly ObservedEvent[],
  options: AttemptOptions,
): ReturnType<typeof setTimeout> | undefined {
  if (!options.trace) return undefined
  return setTimeout(() => {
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
}

async function runAttempt(
  page: Page,
  args: Parameters<Page['goto']>,
  options: AttemptOptions,
): Promise<GotoResult> {
  if (!options.trace) return page.goto(...args)
  const [target] = args
  const start = options.now()
  const { events, stop } = observe(page, options.now)
  const timer = armPendingReport(page, target, start, events, options)
  try {
    return await page.goto(...args)
  } finally {
    clearTimeout(timer)
    stop()
  }
}

interface GuardedConfig {
  readonly target: string
  readonly targetPath: string
  readonly previewOrigin: string
  readonly gotoOptions: Parameters<Page['goto']>[1]
  readonly start: number
  readonly deadline: number | undefined
  readonly stallCheckMs: number
  readonly probeTimeoutMs: number
  readonly token: string
  readonly attemptOptions: AttemptOptions
}

function remainingBudget(deadline: number | undefined, now: () => number): number | undefined {
  if (deadline === undefined) return undefined
  return deadline - now()
}

function withTimeout(
  gotoOptions: Parameters<Page['goto']>[1],
  timeout: number | undefined,
): Parameters<Page['goto']>[1] {
  if (timeout === undefined) return gotoOptions
  return { ...gotoOptions, timeout }
}

interface StallEvidence {
  readonly state: DocumentState
  readonly preview: readonly string[] | string
}

async function verifyStallEvidence(
  page: Page,
  events: readonly ObservedEvent[],
  intercepts: InterceptSnapshot,
  config: GuardedConfig,
  isSettled: () => boolean,
): Promise<StallEvidence | undefined> {
  if (isSettled() || !isStalledOnClient(page, events) || wasDocumentIntercepted(page, intercepts)) {
    return undefined
  }
  const preview = config.attemptOptions.readPreview(config.start)
  if (!hasCompletedServerOk(preview, config.targetPath, config.token)) return undefined

  const beforeProbe = remainingBudget(config.deadline, config.attemptOptions.now)
  const probeBudget =
    beforeProbe === undefined ? config.probeTimeoutMs : Math.min(config.probeTimeoutMs, beforeProbe)
  const state = await probeDocumentState(page, probeBudget)
  if (isSettled() || !isStalledOnClient(page, events) || wasDocumentIntercepted(page, intercepts)) {
    return undefined
  }
  if (!state || state.url !== ABOUT_BLANK || state.navigation.length > 0) return undefined
  return { state, preview }
}

async function runGuardedNavigation(page: Page, config: GuardedConfig): Promise<GotoResult> {
  const { target, previewOrigin, gotoOptions, start, deadline, token, attemptOptions } = config
  const { now } = attemptOptions
  const intercepts = snapshotInterceptions(page, token)
  const result = Promise.withResolvers<GotoResult>()
  let settled = false
  let retrying = false
  let stallTimer: ReturnType<typeof setTimeout> | undefined

  const { events, stop } = observe(page, now, () => {
    clearTimeout(stallTimer)
    stallTimer = undefined
  })
  const reportTimer = armPendingReport(page, target, start, events, attemptOptions)

  const cleanupAttempt1 = () => {
    clearTimeout(stallTimer)
    stallTimer = undefined
    clearTimeout(reportTimer)
    stop()
    interceptedTokens.delete(token)
  }

  const initialBudget = remainingBudget(deadline, now)
  const attempt1Options = {
    ...gotoOptions,
    referer: `${previewOrigin}${NAV_TOKEN_PATH}${token}`,
    ...(initialBudget !== undefined ? { timeout: Math.max(1, initialBudget) } : {}),
  }

  void page.goto(target, attempt1Options).then(
    (response) => {
      if (retrying || settled) return
      settled = true
      cleanupAttempt1()
      result.resolve(response)
    },
    (error: unknown) => {
      if (retrying || settled) return
      settled = true
      cleanupAttempt1()
      result.reject(error)
    },
  )

  const checkStall = async () => {
    const evidence = await verifyStallEvidence(page, events, intercepts, config, () => settled)
    if (!evidence) return

    const beforeLog = remainingBudget(deadline, now)
    if (beforeLog !== undefined && beforeLog <= 0) return

    const diagnostic = {
      target,
      elapsedMs: now() - start,
      events: events.map(formatEvent),
      document: evidence.state,
      preview: evidence.preview,
    }
    attemptOptions.log(
      'Retrying stalled Linux WebKit provisional navigation once',
      JSON.stringify(diagnostic),
    )

    // Recheck deadline and state immediately before dispatch after both probe and logging.
    const retryBudget = remainingBudget(deadline, now)
    if (retryBudget !== undefined && retryBudget <= 0) return
    if (settled || !isStalledOnClient(page, events) || wasDocumentIntercepted(page, intercepts)) {
      return
    }

    retrying = true
    cleanupAttempt1()
    const retryArgs: Parameters<Page['goto']> = [
      target,
      withTimeout(gotoOptions, retryBudget === undefined ? undefined : Math.max(1, retryBudget)),
    ]
    try {
      const recovered = await runAttempt(page, retryArgs, attemptOptions)
      settled = true
      result.resolve(recovered)
    } catch (error) {
      settled = true
      result.reject(error)
    }
  }

  stallTimer = setTimeout(() => {
    void checkStall()
  }, config.stallCheckMs)

  return result.promise
}

/**
 * Navigates `page` and recovers once from Linux WebKit's upstream COOP provisional-load stall
 * where the preview server finished delivering `200 OK` for this exact navigation request, yet
 * WebKit stays at `about:blank` with only a `document` request and zero responses or workers.
 */
export async function navigateWith(
  page: Page,
  args: Parameters<Page['goto']>,
  runtime: NavigateRuntime = {},
): Promise<GotoResult> {
  const platform = runtime.platform ?? process.platform
  const envBrowser = runtime.envBrowser ?? process.env.BROWSER
  const previewOrigin = runtime.previewOrigin ?? defaultPreviewOrigin()
  const trace = runtime.trace ?? Boolean(traceLoads)
  const defaultTimeoutMs = runtime.defaultTimeoutMs ?? DEFAULT_GOTO_TIMEOUT_MS
  const reportAfterMs = runtime.reportAfterMs ?? REPORT_AFTER_MS
  const stallCheckMs = runtime.stallCheckMs ?? STALL_CHECK_MS
  const probeTimeoutMs = runtime.probeTimeoutMs ?? DOCUMENT_PROBE_TIMEOUT_MS
  const now = runtime.now ?? Date.now
  const readPreview = runtime.readPreview ?? previewSince
  const createToken = runtime.createToken ?? defaultToken
  const log = runtime.log ?? console.log
  const attemptOptions: AttemptOptions = { trace, reportAfterMs, now, readPreview, log }

  const [target, gotoOptions] = args
  const initialWebKit = isLinuxWebKit(page, platform, envBrowser) && page.url() === ABOUT_BLANK
  const documentRoute = initialWebKit && initialDocumentRoute(target)
  if (documentRoute) {
    // WebKit 325840: let the old process report load start before the COOP response can
    // trigger a process swap. Keep existing routes in control and remove only ours after goto.
    const admission = await page.route(documentRoute, (route) => route.fallback())
    try {
      return await runAttempt(page, args, attemptOptions)
    } finally {
      await admission.dispose()
    }
  }

  const targetPath = resolvePreviewTarget(target, previewOrigin)
  const callerTimeout = gotoOptions?.timeout ?? defaultTimeoutMs
  const canRecover =
    initialWebKit &&
    gotoOptions?.referer === undefined &&
    targetPath !== undefined &&
    previewOrigin !== undefined &&
    (callerTimeout === 0 || callerTimeout > stallCheckMs)

  if (!canRecover) return runAttempt(page, args, attemptOptions)

  const start = now()
  const deadline = callerTimeout === 0 ? undefined : start + callerTimeout
  return runGuardedNavigation(page, {
    target,
    targetPath,
    previewOrigin,
    gotoOptions,
    start,
    deadline,
    stallCheckMs,
    probeTimeoutMs,
    token: createToken(),
    attemptOptions,
  })
}

/** `url` with the shell mode pinned, unless it already names one. */
export function shellUrl(url: string, mode: ShellModeValue): string {
  const absolute = /^https?:/.test(url)
  const parsed = new URL(url, 'http://localhost')
  if (!parsed.searchParams.has(SHELL_QUERY_PARAM)) parsed.searchParams.set(SHELL_QUERY_PARAM, mode)
  if (absolute) return parsed.href
  return `${parsed.pathname}${parsed.search}${parsed.hash}`
}

// An injected consumer has to choose its target before the first module request.
const nextShell = new WeakMap<Page, ShellModeValue>()

export function pinShell(page: Page, mode: ShellModeValue) {
  nextShell.set(page, mode)
}

/** Log from the test process first. A frozen document may never answer evaluate. */
export function navigate(page: Page, ...args: Parameters<Page['goto']>) {
  const mode = nextShell.get(page)
  if (!mode) return navigateWith(page, args)
  nextShell.delete(page)
  return navigateWith(page, [shellUrl(args[0], mode), args[1]])
}
