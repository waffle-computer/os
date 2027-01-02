import { readFileSync } from 'node:fs'
import { expect, type Page } from '@playwright/test'
import { CONSOLE_GRAPH, type ConsoleGraph } from '../../scripts/console-graph'
import { RELEASE_BASE } from '../../scripts/release-pin'
import { PageLoad } from '../../scripts/update-contract'
import { requiredAssets } from '../required-assets'
import { entry } from './boot-assets'
import { ENTRY } from './first-files-site'

interface Observations {
  readonly links: string[]
  readonly workers: string[]
  readonly mounts: string[]
  readonly graphics: string[]
}

declare global {
  interface Window {
    consoleObservations: Observations
  }
}

/** Runs before the entry script. A failed preload can disappear before the next frame. */
function observeDocument() {
  const seen: Observations = { links: [], workers: [], mounts: [], graphics: [] }
  const preload = 'link[rel~="modulepreload"][href], link[rel~="preload"][href]'
  const desktop = [
    'main[data-shell="desktop"]',
    '#desktop-stage > :not(#console)',
    '.waffle-desktop',
    '.desktop-top',
    '.wos-wm',
    '.wos-win',
    '.wos-system-log',
    '.wayland-window',
    '.wos-popup-layer',
    '.wos-ime-input',
  ].join(',')
  const inspect = (node: Node) => {
    if (!(node instanceof Element)) return
    if (node instanceof HTMLLinkElement && node.matches(preload)) seen.links.push(node.href)
    for (const link of node.querySelectorAll<HTMLLinkElement>(preload)) seen.links.push(link.href)
    const mount = node.matches(desktop) ? node : node.querySelector(desktop)
    if (mount) seen.mounts.push(mount.tagName + '.' + mount.className)
  }
  const collect = (record: MutationRecord) => {
    if (record.attributeName) inspect(record.target)
    for (const node of record.addedNodes) inspect(node)
  }
  new MutationObserver((records) => {
    for (const record of records) collect(record)
  }).observe(document, {
    subtree: true,
    childList: true,
    attributeFilter: ['href', 'rel', 'data-shell', 'class'],
  })

  // A constructor can fail before Playwright receives a worker event.
  window.Worker = new Proxy(window.Worker, {
    construct(target, args, constructor) {
      seen.workers.push(new URL(args[0], document.baseURI).href)
      return Reflect.construct(target, args, constructor)
    },
  })

  // Record calls before a backend can fail and silently fall back to Canvas 2D.
  const watch = (canvas: HTMLCanvasElement | OffscreenCanvas) => {
    canvas.getContext = new Proxy(canvas.getContext, {
      apply(method, receiver, args) {
        seen.graphics.push(String(args[0]))
        return Reflect.apply(method, receiver, args)
      },
    })
  }
  watch(HTMLCanvasElement.prototype)
  if (typeof OffscreenCanvas !== 'undefined') watch(OffscreenCanvas.prototype)
  if (navigator.gpu) {
    const adapter = navigator.gpu.requestAdapter.bind(navigator.gpu)
    navigator.gpu.requestAdapter = (...args) => {
      seen.graphics.push('requestAdapter')
      return adapter(...args)
    }
  }
  window.consoleObservations = seen
}

/** Context requests include worker traffic and attempts that never receive a response. */
export async function watchResources(page: Page, downloads?: ReadonlyMap<string, number>) {
  const graph = JSON.parse(readFileSync('dist/' + CONSOLE_GRAPH, 'utf8')) as ConsoleGraph
  const forbidden = new Set(graph.forbidden)
  const allowed = new Set(graph.allowed)
  expect(forbidden).toContain(entry(PageLoad.Desktop))
  expect(forbidden).toContain(entry(PageLoad.Presentation))
  expect(allowed).toContain(entry(PageLoad.Console))
  const paths = new Set<string>()
  const record = (source: { url(): string }) => {
    if (source.url()) paths.add(new URL(source.url()).pathname)
  }
  page.context().on('request', record).on('requestfailed', record).on('serviceworker', record)
  page.on('worker', record)
  await page.addInitScript(observeDocument)

  const snapshot = async () => {
    const seen = await page.evaluate(() => ({
      ...window.consoleObservations,
      resources: performance.getEntriesByType('resource').map(({ name }) => name),
    }))
    for (const url of seen.links.concat(seen.workers, seen.resources))
      paths.add(new URL(url).pathname)
    for (const url of downloads?.keys() ?? []) paths.add(new URL(url, page.url()).pathname)
    return seen
  }
  const desktopFiles = () => Array.from(paths).filter((path) => forbidden.has(path))
  return {
    desktopFiles,
    async expectFirmwareOnly() {
      const seen = await snapshot()
      const firmware = requiredAssets('dist', PageLoad.Bootloader)
      const packages = new URL(RELEASE_BASE).pathname
      const other = Array.from(paths).filter(
        (path) => !ENTRY.test(path) && !firmware.includes(path),
      )
      expect(
        other.filter((path) => path.startsWith(packages) || /\.(?:js|wasm|tgz)$/.test(path)),
      ).toEqual([])
      expect(desktopFiles()).toEqual([])
      expect(seen.workers).toEqual([])
      expect(await page.evaluate(() => Boolean(globalThis.waffleEarly))).toBe(false)
    },
    async expectTextOnly() {
      const seen = await snapshot()
      expect(desktopFiles()).toEqual([])
      expect(
        Array.from(paths).filter((path) => path.startsWith('/assets/') && !allowed.has(path)),
      ).toEqual([])
      expect(paths).toContain(entry(PageLoad.Console))
      expect(paths).toContain(entry(PageLoad.Session))
      expect(seen.workers.length).toBeGreaterThan(0)
      expect(seen.mounts).toEqual([])
      expect(Array.from(new Set(seen.graphics))).toEqual(['2d'])
    },
  }
}
