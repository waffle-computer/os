import { beforeEach, expect, spyOn, test } from 'bun:test'
import { FIRST_FILES_ID, type EarlyFiles } from '../../src/early/contract'
import { ShellMode } from '../../src/shell-mode'
import {
  askForFirstFiles,
  cancelEarlyDownloads,
  earlyFetch,
  endSupportDownload,
  selectFirstFiles,
} from '../../src/early/downloads'
import { fakeFetch } from './fixtures/built-page'
import { installPageGlobals } from './fixtures/page-globals'

const ORIGIN = 'https://os.example'
const FILE = '/assets/bridge.wasm'

beforeEach(() => {
  installPageGlobals({ location: new URL(ORIGIN), waffleEarly: undefined })
})

/** A page that has asked for `FILE` already. */
function startedPage(response = Promise.resolve(new Response('early'))) {
  const stop = new AbortController()
  const downloads = new Map([[ORIGIN + FILE, { response, stop }]])
  globalThis.waffleEarly = { downloads, supportWorker: FILE, ended: false, programs: '' }
  return stop.signal
}

async function text(response: Response): Promise<string> {
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.text()
}

/** Every request that the page makes from here on gets this answer. */
function answerLater(answer: string) {
  const request = spyOn(globalThis, 'fetch')
  request.mockImplementation(fakeFetch(async () => new Response(answer)))
  return request
}

test('the first caller takes the early download, and the next one downloads again', async () => {
  startedPage()
  using request = answerLater('later')
  expect(await earlyFetch(FILE, {}, text)).toBe('early')
  expect(request).not.toHaveBeenCalled()
  expect(await earlyFetch(FILE, {}, text)).toBe('later')
})

const cutShort = () =>
  new Response(new ReadableStream({ start: (body) => body.error(new TypeError('Lost')) }))

test.each([
  ['answered 503', async () => new Response(null, { status: 503 })],
  ['got no answer', () => Promise.reject(new TypeError('Offline'))],
  ['broke off', async () => cutShort()],
])('an early download that %s is asked for again', async (_, response) => {
  startedPage(response())
  using request = answerLater('later')
  expect(await earlyFetch(FILE, {}, text)).toBe('later')
  expect(request).toHaveBeenCalledTimes(1)
})

test('a download that is taken ends with its caller, and not with the rest', async () => {
  const stop = startedPage()
  const caller = new AbortController()
  await earlyFetch(FILE, caller, text)
  cancelEarlyDownloads()
  expect(stop.aborted).toBe(false)
  caller.abort('left')
  expect(stop.reason).toBe('left')
})

test('a caller that gives up ends the download and asks for nothing', async () => {
  const pending = Promise.withResolvers<Response>()
  const stop = startedPage(pending.promise)
  stop.addEventListener('abort', () => pending.reject(stop.reason))
  using request = answerLater('later')
  const reading = earlyFetch(FILE, { signal: AbortSignal.abort('left') }, text)
  await expect(reading).rejects.toBe('left')
  expect(stop.reason).toBe('left')
  expect(request).not.toHaveBeenCalled()
})

test('nobody can take a download that was cancelled', async () => {
  const stop = startedPage()
  using request = answerLater('later')
  cancelEarlyDownloads()
  expect(stop.aborted).toBe(true)
  expect(await earlyFetch(FILE, {}, text)).toBe('later')
  expect(request).toHaveBeenCalledTimes(1)
})

test('the support check does not wait for a download of the page', () => {
  const stop = startedPage()
  endSupportDownload()
  expect(stop.aborted).toBe(true)
})

interface Link {
  href: string
  onload(): void
  onerror(): void
}

const PROGRAM = 'https://packages.example/bash.wasm'
const FILES: EarlyFiles = {
  terminal: ['/terminal.js'],
  desktop: {
    renderers: { webgl: ['/webgl.js'], webgpu: ['/webgpu.js'] },
    pixels: ['/pixels.js'],
    display: ['/display.js'],
  },
  downloads: ['/emulator.wasm'],
  system: ['/runtime.js'],
  kernel: '/kernel.wasm',
  supportWorker: '/support.js',
  programs: [{ url: PROGRAM, sha256: 'bash' }],
}
const LINUX = 'Linux x86_64'

const turn = () => new Promise((resolve) => setTimeout(resolve))

/** Starts a built page in a browser on `platform` whose programs on the disk are `installed`. */
async function startPage({
  platform = LINUX,
  installed = '',
  frame = true,
  emulator = new Response(''),
} = {}) {
  const frames: (() => void)[] = []
  const links: Link[] = []
  const removed: string[] = []
  const createElement = () => {
    const link = { href: '', remove: () => removed.push(link.href) }
    return link
  }
  const list = { textContent: JSON.stringify(FILES) }
  installPageGlobals({
    document: {
      createElement,
      getElementById: (id: string) => (id === FIRST_FILES_ID ? list : null),
      head: { append: (link: Link) => links.push(link) },
    },
    localStorage: { getItem: () => installed },
    navigator: { platform, userAgent: '' },
    requestAnimationFrame: (callback: () => void) => frames.push(callback),
    window: new EventTarget(),
  })
  const request = answerLater('').mockImplementation(
    fakeFetch(async (url) =>
      String(url).endsWith('/emulator.wasm') ? emulator : new Response(''),
    ),
  )
  askForFirstFiles()
  const draw = () => {
    for (const callback of frames.splice(0)) callback()
    return turn()
  }
  if (frame) await draw()
  return {
    draw,
    links,
    removed,
    request,
    scripts: () => links.map(({ href }) => href),
    fetched: () =>
      request.mock.calls.map(([url]) => (url instanceof Request ? url.url : url.toString())),
    [Symbol.dispose]: () => request.mockRestore(),
  }
}

async function loadAll(links: readonly Link[]) {
  for (const link of links.slice()) link.onload()
  await turn()
}

test.each([
  [LINUX, '/webgl.js'],
  ['MacIntel', '/webgpu.js'],
])(
  'a Desktop choice before paint on %s asks only for the first renderer',
  async (platform, renderer) => {
    using page = await startPage({ platform, frame: false })
    selectFirstFiles(ShellMode.Desktop)
    expect(page.scripts().concat(page.fetched())).toEqual([])
    await page.draw()
    expect(page.scripts()).toEqual(['/terminal.js', '/pixels.js', renderer])
    page.links[0]!.onload()
    await turn()
    expect(page.scripts()).not.toContain('/runtime.js')
    await loadAll(page.links)
    expect(page.scripts()).toContain('/runtime.js')
    expect(page.scripts()).toContain('/display.js')
  },
)

test('a Desktop choice after the shared requests finish adds only Desktop files once', async () => {
  using page = await startPage()
  await loadAll(page.links)
  expect(page.scripts()).toEqual(['/terminal.js', FILES.kernel, '/runtime.js'])
  selectFirstFiles(ShellMode.Desktop)
  selectFirstFiles(ShellMode.Desktop)
  await turn()
  await loadAll(page.links)
  expect(page.scripts()).toEqual([
    '/terminal.js',
    FILES.kernel,
    '/runtime.js',
    '/pixels.js',
    '/webgl.js',
    '/display.js',
  ])
})

test('Console never checks the backend order, including after an interrupted POST', async () => {
  using page = await startPage({ frame: false })
  installPageGlobals({ navigator: undefined })
  cancelEarlyDownloads()
  selectFirstFiles(ShellMode.Desktop)
  askForFirstFiles()
  selectFirstFiles(ShellMode.Console)
  selectFirstFiles(ShellMode.Desktop)
  await page.draw()
  await loadAll(page.links)
  expect(page.scripts()).toEqual(['/terminal.js', FILES.kernel, '/runtime.js'])
  expect(page.fetched()).toEqual([ORIGIN + '/emulator.wasm', ORIGIN + '/support.js', PROGRAM])
})

test('cancelling the chosen Desktop also cancels its pending display preloads', async () => {
  using page = await startPage()
  selectFirstFiles(ShellMode.Desktop)
  await turn()
  expect(page.scripts()).toContain('/pixels.js')
  cancelEarlyDownloads()
  await loadAll(page.links)
  expect(page.scripts()).not.toContain('/display.js')
  expect(page.scripts()).not.toContain('/runtime.js')
})

test('the system comes after the terminal', async () => {
  using page = await startPage()
  expect(page.scripts()).not.toContain('/runtime.js')
  const early = [ORIGIN + '/emulator.wasm', ORIGIN + '/support.js']
  expect(page.fetched()).toEqual(early)
  await loadAll(page.links)
  expect(page.scripts()).toContain('/runtime.js')
  expect(page.fetched()).toEqual(early.concat(PROGRAM))
})

test('the kernel is there for a plain fetch of the runtime', async () => {
  using page = await startPage()
  expect(page.scripts()).not.toContain(FILES.kernel)
  await loadAll(page.links)
  expect(page.links.find(({ href }) => href === FILES.kernel)).toMatchObject({
    rel: 'preload',
    as: 'fetch',
    crossOrigin: '',
  })
  // A `fetch` of the page's own would not be shared with the runtime's.
  expect(page.fetched()).not.toContain(ORIGIN + FILES.kernel)
})

test('the page leaves out programs that are on the disk', async () => {
  using page = await startPage({ installed: 'bash' })
  await loadAll(page.links)
  expect(page.scripts()).toContain('/runtime.js')
  expect(page.fetched()).not.toContain(PROGRAM)
})

test('a program that somebody has asked for by then is not asked for twice', async () => {
  using page = await startPage()
  await earlyFetch(PROGRAM, {}, text)
  await loadAll(page.links)
  expect(page.fetched().filter((url) => url === PROGRAM)).toHaveLength(1)
})

test('a script that did not arrive leaves the page, so an import asks for it again', async () => {
  using page = await startPage()
  page.links[0]!.onerror()
  expect(page.removed).toEqual(['/terminal.js'])
})

test('a page that has given up asks for nothing more', async () => {
  using page = await startPage()
  const asked = page.scripts()
  cancelEarlyDownloads()
  await loadAll(page.links)
  expect(page.scripts()).toEqual(asked)
})

test('the page asks for nothing before its first frame', async () => {
  using page = await startPage({ frame: false })
  await turn()
  expect(page.scripts().concat(page.fetched())).toEqual([])
  await page.draw()
  expect(page.scripts()).toContain('/terminal.js')
})

test('a page that gives up before its first frame asks for nothing', async () => {
  using page = await startPage({ frame: false })
  cancelEarlyDownloads()
  await page.draw()
  expect(page.scripts().concat(page.fetched())).toEqual([])
})

test('the system waits for the whole emulator, and not only for the answer', async () => {
  const body = new TransformStream<Uint8Array, Uint8Array>()
  using page = await startPage({ emulator: new Response(body.readable) })
  await loadAll(page.links)
  expect(page.scripts()).not.toContain('/runtime.js')
  await body.writable.close()
  await turn()
  expect(page.scripts()).toContain('/runtime.js')
})
