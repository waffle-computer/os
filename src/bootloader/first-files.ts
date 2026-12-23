/**
 * Runs in the page before its first script arrives, and asks for everything the first prompt needs.
 * Without it the browser learns of these files one after the other, as each one that needs them runs.
 */
import { automaticGpuBackends } from 'virtual:terminal-backends'
import { BOOT_MENU_VALUE, BOOT_QUERY_PARAM } from './contract'
import {
  INSTALLED_KEY,
  programVersions,
  WorkerGroup,
  type EarlyDownload,
  type EarlyPage,
} from '../early/contract'
import { cancelEarlyDownloads } from '../early/downloads'

/** The build replaces the name by the whole list, so it is used once. */
const files = EARLY_FILES
const downloads = new Map<string, EarlyDownload>()
const failed = new Set<string>()
const stopWorkers = new AbortController()
const programs = programVersions(files.programs)

function link(rel: string, path: string, as?: string): HTMLLinkElement {
  const element = document.createElement('link')
  element.rel = rel
  if (as) element.as = as
  element.crossOrigin = ''
  element.href = path
  document.head.append(element)
  return element
}

/**
 * Settles once the script is there or has failed. The page adds no second link for a file that has
 * one, so it has to hear of a failure from here.
 */
function script(path: string): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  const element = link('modulepreload', path)
  element.onload = () => resolve()
  element.onerror = () => {
    failed.add(path)
    resolve()
  }
  return promise
}

function download(file: string): void {
  const url = new URL(file, location.href).href
  const stop = new AbortController()
  const response = fetch(url, { signal: stop.signal })
  // Whoever takes the download hears of its failure.
  response.catch(() => {})
  downloads.set(url, { response, stop })
}

/**
 * A Worker loads its own script, so the page can only have the file ready in the browser's cache. A
 * link would not do: Chromium sends its `Origin` with it, and a server can answer that differently.
 */
function cache(paths: readonly string[]): Promise<void> {
  const { signal } = stopWorkers
  const load = (path: string) => fetch(path, { signal }).then((response) => response.arrayBuffer())
  return Promise.allSettled(paths.map(load)).then(() => {})
}

function installed(): boolean {
  try {
    return localStorage.getItem(INSTALLED_KEY) === programs
  } catch {
    // A page without storage does not start the system either, and says why.
    return true
  }
}

function start(): EarlyPage['workers'] {
  const { styles, terminal, renderers, fetched, system, workers } = files
  for (const path of styles) link('preload', path, 'style')
  const renderer = renderers[automaticGpuBackends()[0]!] ?? []
  for (const path of terminal.concat(renderer)) void script(path)
  for (const path of fetched) link('preload', path, 'fetch')
  for (const path of files.downloads) download(path)
  const scripts = system.map(script)
  const cached = {
    [WorkerGroup.Storage]: Promise.all(scripts.concat(cache(workers[WorkerGroup.Storage]))),
    [WorkerGroup.Processes]: cache(workers[WorkerGroup.Processes]),
  }
  if (!installed()) for (const { url } of files.programs) download(url)
  return cached
}

window.addEventListener('pagehide', cancelEarlyDownloads)
const menu = new URLSearchParams(location.search).get(BOOT_QUERY_PARAM) === BOOT_MENU_VALUE
const none = Promise.resolve()
const workers = menu ? { [WorkerGroup.Storage]: none, [WorkerGroup.Processes]: none } : start()
globalThis.waffleEarly = { downloads, failed, programs, workers, stopWorkers }
