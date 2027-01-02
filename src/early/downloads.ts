import { automaticGpuBackends } from '../../node_modules/ghostty-webgpu/dist/render/shared/backend-order.js'
import { ShellMode, type ShellModeValue } from '../shell-mode'
import { FIRST_FILES_ID, type EarlyFiles, type EarlyProgram } from './contract'

interface EarlyDownload {
  readonly response: Promise<Response>
  readonly stop: AbortController
}

interface EarlyPage {
  /** Every file that somebody has asked for, by URL, with its download until somebody takes that. */
  readonly downloads: Map<string, EarlyDownload | undefined>
  readonly supportWorker: string
  /** The page has all it wants, or has given up. It asks for nothing more by itself. */
  ended: boolean
  /** Names the versions of the programs for `INSTALLED_KEY`. */
  readonly programs: string
  select?: (mode: ShellModeValue) => void
}

declare global {
  /** The downloads that the page has started ahead of the code that needs them. */
  var waffleEarly: EarlyPage | undefined
}

/** Says which programs are on the disk, before any code can read the disk. */
const INSTALLED_KEY = 'wos-programs'

const versions = (programs: readonly EarlyProgram[]) => programs.map((p) => p.sha256).join(' ')

function installed(programs: string): boolean {
  try {
    return localStorage.getItem(INSTALLED_KEY) === programs
  } catch {
    // A page without storage does not start the system either, and says why.
    return true
  }
}

/** The system is up, so its programs are on the disk. The next start leaves them out. */
export function rememberPrograms(): void {
  const programs = globalThis.waffleEarly?.programs
  if (!programs) return
  try {
    localStorage.setItem(INSTALLED_KEY, programs)
  } catch {
    // The next start then downloads programs that it has.
  }
}

/**
 * Settles once the file is there or has failed. A failed link leaves the page: an import adds no
 * link of its own beside it, and has to ask for the file again and report the failure itself.
 */
function preload(path: string, how: Pick<HTMLLinkElement, 'rel'> & { as?: string }): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  const link = Object.assign(document.createElement('link'), how)
  link.crossOrigin = ''
  link.href = path
  link.onload = () => resolve()
  link.onerror = () => {
    link.remove()
    resolve()
  }
  document.head.append(link)
  return promise
}

const script = (path: string) => preload(path, { rel: 'modulepreload' })
/** For a file that a library downloads with its own plain `fetch`, which then takes this download. */
const fetched = (path: string) => preload(path, { rel: 'preload', as: 'fetch' })

function download({ downloads }: EarlyPage, file: string): Promise<Response> | undefined {
  const url = new URL(file, location.href).href
  if (downloads.has(url)) return
  const stop = new AbortController()
  const response = fetch(url, { signal: stop.signal })
  downloads.set(url, { response, stop })
  // Whoever takes the download hears of its failure.
  response.catch(() => {})
  return response
}

/** Settles once the whole file is here, or has failed. Reading a copy leaves the answer to its user. */
async function arrival(page: EarlyPage, file: string): Promise<void> {
  await download(page, file)
    ?.then((response) => response.clone().arrayBuffer())
    .catch(() => {})
}

async function askTerminal(page: EarlyPage, files: EarlyFiles): Promise<void> {
  if (page.ended) return
  const scripts = files.terminal.map(script)
  const downloads = files.downloads.concat(files.supportWorker)
  await Promise.all(scripts.concat(downloads.map((file) => arrival(page, file))))
}

async function askDesktop(
  page: EarlyPage,
  { desktop }: EarlyFiles,
  terminal: Promise<void>,
): Promise<void> {
  if (page.ended) return
  const renderer = desktop.renderers[automaticGpuBackends()[0]!] ?? []
  await Promise.all(desktop.pixels.concat(renderer).map(script).concat(terminal))
  if (page.ended) return
  for (const file of desktop.display) void script(file)
}

/** The terminal shows first, so the many files of the system may not share the line with its own. */
async function ask(page: EarlyPage, files: EarlyFiles, paint: Promise<void>): Promise<void> {
  const terminal = paint.then(() => askTerminal(page, files))
  let desktop: Promise<void> | undefined
  page.select = (mode) => {
    delete page.select
    if (mode !== ShellMode.Desktop) return
    desktop = paint.then(() => askDesktop(page, files, terminal))
  }
  await terminal
  await desktop
  if (page.ended) return
  void fetched(files.kernel)
  for (const path of files.system) void script(path)
  if (installed(page.programs)) return
  for (const { url } of files.programs) void download(page, url)
}

/**
 * Asks for everything that the first prompt needs. Otherwise the browser learns of these files one
 * after the other, as each one that needs them runs. A development server gives no list, and a tab in
 * the background draws no frame, so it asks for nothing ahead.
 */
export function askForFirstFiles(): void {
  if (globalThis.waffleEarly && !globalThis.waffleEarly.ended) return
  const list = document.getElementById(FIRST_FILES_ID)?.textContent
  if (!list) return
  const files = JSON.parse(list) as EarlyFiles
  const { supportWorker } = files
  const programs = versions(files.programs)
  const page: EarlyPage = { downloads: new Map(), supportWorker, ended: false, programs }
  globalThis.waffleEarly = page
  window.addEventListener('pagehide', cancelEarlyDownloads)
  // WebKit can hold back a page's first frame for the scripts that it has asked for by then.
  const paint = Promise.withResolvers<void>()
  void ask(page, files, paint.promise)
  requestAnimationFrame(() => setTimeout(paint.resolve))
}

/** Commit at most once per start. The choice and first paint can arrive in either order. */
export function selectFirstFiles(mode: ShellModeValue): void {
  globalThis.waffleEarly?.select?.(mode)
}

function take(url: string): EarlyDownload | undefined {
  const downloads = globalThis.waffleEarly?.downloads
  const early = downloads?.get(url)
  downloads?.set(url, undefined)
  return early
}

/**
 * Downloads `file` and reads the answer with `read`. If the page has asked for the file already, the
 * caller takes over that download, and its signal ends it. One that fails or brings the wrong answer
 * counts for nothing: the file is asked for again, as if the page had never done so.
 */
export async function earlyFetch<T>(
  file: string | URL,
  { signal }: { readonly signal?: AbortSignal },
  read: (response: Response) => Promise<T>,
): Promise<T> {
  const url = new URL(file, location.href).href
  const early = take(url)
  if (early) {
    const stop = () => early.stop.abort(signal?.reason)
    if (signal?.aborted) stop()
    signal?.addEventListener('abort', stop, { once: true })
    try {
      return await read(await early.response)
    } catch {
      signal?.throwIfAborted()
    }
  }
  return read(await fetch(url, { signal }))
}

/**
 * The support check starts now. A browser can let a Worker wait for a download of the same file by
 * the page, so one that has not finished ends here.
 */
export function endSupportDownload(): void {
  const page = globalThis.waffleEarly
  if (page) take(new URL(page.supportWorker, location.href).href)?.stop.abort()
}

/** Ends the downloads that nobody has taken. Whatever needs such a file later asks for it again. */
export function cancelEarlyDownloads(): void {
  const page = globalThis.waffleEarly
  if (!page) return
  page.ended = true
  delete page.select
  for (const early of page.downloads.values()) early?.stop.abort()
  page.downloads.clear()
}
