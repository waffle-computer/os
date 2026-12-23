import { afterEach, beforeEach, expect, jest, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { WorkerGroup, type EarlyPage } from '../../src/early/contract'
import { cancelEarlyDownloads, earlyFetch, workerFiles } from '../../src/early/downloads'
import { fakeFetch } from './fixtures/built-page'

const ORIGIN = 'https://os.example'
const FILE = '/assets/bridge.wasm'
const { location } = globalThis

beforeEach(() => {
  Object.assign(globalThis, { location: new URL(ORIGIN) })
})
afterEach(() => {
  Object.assign(globalThis, { location, waffleEarly: undefined })
})

/** A page that has asked for `FILE` already. */
function startedPage() {
  const stop = new AbortController()
  const early = new Response('early')
  const downloads = new Map([[ORIGIN + FILE, { response: Promise.resolve(early), stop }]])
  const storage = Promise.withResolvers<void>()
  const workers = {
    [WorkerGroup.Storage]: storage.promise,
    [WorkerGroup.Processes]: Promise.resolve(),
  }
  const stopWorkers = new AbortController()
  globalThis.waffleEarly = { downloads, failed: new Set(), programs: '', workers, stopWorkers }
  return { early, stop: stop.signal, storage, workersStopped: stopWorkers.signal }
}

test('the first caller takes the early download, and the next one downloads again', async () => {
  const { early } = startedPage()
  const later = new Response('later')
  using request = spyOn(globalThis, 'fetch')
  request.mockImplementation(fakeFetch(async () => later))
  expect(await earlyFetch(FILE)).toBe(early)
  expect(request).not.toHaveBeenCalled()
  expect(await earlyFetch(FILE)).toBe(later)
})

test('a download that is taken ends with its caller, and not with the rest', async () => {
  const { stop } = startedPage()
  const caller = new AbortController()
  await earlyFetch(FILE, { signal: caller.signal })
  cancelEarlyDownloads()
  expect(stop.aborted).toBe(false)
  caller.abort('left')
  expect(stop.reason).toBe('left')
})

test('a caller that has already given up ends the download', async () => {
  const { stop } = startedPage()
  await earlyFetch(FILE, { signal: AbortSignal.abort('left') })
  expect(stop.reason).toBe('left')
})

test('nobody can take a download that was cancelled', async () => {
  const { stop } = startedPage()
  const later = new Response('later')
  using request = spyOn(globalThis, 'fetch')
  request.mockImplementation(fakeFetch(async () => later))
  cancelEarlyDownloads()
  expect(stop.aborted).toBe(true)
  expect(await earlyFetch(FILE)).toBe(later)
})

test('Workers start once their own files are in the cache', async () => {
  const { storage } = startedPage()
  let started = false
  const starting = workerFiles(WorkerGroup.Storage).then(() => (started = true))
  await workerFiles(WorkerGroup.Processes)
  expect(started).toBe(false)
  storage.resolve()
  await starting
})

test('a file that never arrives holds its Worker for a while only', async () => {
  jest.useFakeTimers()
  try {
    startedPage()
    const starting = workerFiles(WorkerGroup.Storage)
    jest.runAllTimers()
    await starting
  } finally {
    jest.useRealTimers()
  }
})

test('cancelling the early downloads ends those for the Workers', () => {
  const { workersStopped } = startedPage()
  cancelEarlyDownloads()
  expect(workersStopped.aborted).toBe(true)
})

interface Link {
  rel: string
  href: string
}

/** Runs the built page's inline script in a browser on `platform`, and collects what it asks for. */
function runInlineScript(platform: string, search = '') {
  const html = readFileSync('dist/index.html', 'utf8')
  const code = html.match(/<script type="module"[^>]*><\/script>\s*<script>([^]*?)<\/script>/)![1]!
  const links: Link[] = []
  const page = {
    document: { createElement: () => ({}), head: { append: (link: Link) => links.push(link) } },
    location: new URL(ORIGIN + '/' + search),
    localStorage: { getItem: () => null },
    navigator: { platform, userAgent: '' },
    window: new EventTarget(),
    fetch: () => new Promise(() => {}),
    globalThis: {} as { waffleEarly?: EarlyPage },
  }
  new Function(...Object.keys(page), code)(...Object.values(page))
  return { links, early: page.globalThis.waffleEarly! }
}

/** The scripts that the page asks for on one platform and not on the other. */
function onlyOn(platform: string, other: string): readonly string[] {
  const common = new Set(runInlineScript(other).links.map(({ href }) => href))
  const { links } = runInlineScript(platform)
  return links.map(({ href }) => href).filter((href) => !common.has(href))
}

test('the page names the renderer that the terminal tries first in this browser', () => {
  const webgpu = onlyOn('MacIntel', 'Linux x86_64')
  const webgl = onlyOn('Linux x86_64', 'MacIntel')
  expect(webgpu).toEqual([expect.stringContaining('/assets/renderer-')])
  expect(webgl.toSorted()).toEqual([
    expect.stringContaining('/assets/fallback-'),
    expect.stringContaining('/assets/renderer-'),
  ])
})

test('the inline script leaves the boot menu alone', () => {
  const { links, early } = runInlineScript('Linux x86_64', '?boot=menu')
  expect(links).toEqual([])
  expect(early.downloads.size).toBe(0)
})
