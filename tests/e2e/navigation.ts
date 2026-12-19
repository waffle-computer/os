import type { Page, Request, Response } from '@playwright/test'
import { readFileSync } from 'node:fs'

export const previewLog = 'test-results/webkit-preview.log'
export const traceLoads = process.env.CI && process.env.BROWSER === 'webkit'
const REPORT_AFTER_MS = 20_000

function previewSince(start: number) {
  try {
    return readFileSync(previewLog, 'utf8')
      .split('\n')
      .filter((line) => Number.parseInt(line, 10) >= start)
  } catch (error) {
    return String(error)
  }
}

function documentState() {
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

function observe(page: Page) {
  const events: unknown[] = []
  const request = (r: Request) => events.push([Date.now(), r.resourceType(), r.url()])
  const response = (r: Response) => events.push([Date.now(), r.status(), r.url()])
  const finished = (r: Request) => events.push([Date.now(), 'finished', r.url()])
  const failed = (r: Request) => events.push([Date.now(), r.failure(), r.url()])
  const loaded = () => events.push([Date.now(), 'load'])
  const interactive = () => events.push([Date.now(), 'domcontentloaded'])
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

/** Log from the test process first. A frozen document may never answer evaluate. */
export async function navigate(page: Page, ...args: Parameters<Page['goto']>) {
  if (!traceLoads) return page.goto(...args)

  const [target] = args
  const start = Date.now()
  const { events, stop } = observe(page)
  const timer = setTimeout(() => {
    const preview = previewSince(start)
    const workers = page.workers().map((worker) => worker.url())
    const snapshot = { start, target, url: page.url(), events, workers, preview }
    console.log('Pending navigation', JSON.stringify(snapshot))
    void page.evaluate(documentState).then(
      (state) => console.log('Document state', JSON.stringify(state)),
      (error: unknown) => console.log('Document probe failed', String(error)),
    )
  }, REPORT_AFTER_MS)
  try {
    return await page.goto(...args)
  } finally {
    clearTimeout(timer)
    stop()
  }
}
