import { expect, type Page } from '@playwright/test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { META_PREFIX, PageLoad } from '../../scripts/update-contract'
import { ShellMode } from '../../src/shell-mode'
import { WindowKind, type LayoutModeValue, type WindowRect } from '../../src/wm'
import { desktopNotice } from './desktop-controls'
import { open, screen, sessionState } from './workspace'

/** Desktop mode opens Terminal 1 in a window on every boot. */
export const FIRST_TERMINAL = 'terminal-1'

export function windowFrame(page: Page, id: string) {
  return page.locator(`.wos-win[data-window-id="${id}"]`)
}

/** Boots `url` in Desktop mode and waits for Terminal 1's window to hold a focused prompt. */
export async function openDesktop(page: Page, url = '/') {
  await open(page, url, ShellMode.Desktop)
  await expect(windowFrame(page, FIRST_TERMINAL)).toBeVisible()
  const desktop = await loadDesktopModule(page)
  await expect
    .poll(() => desktop.evaluate((d) => d.desktopSnapshot().focusedId))
    .toBe(FIRST_TERMINAL)
  return desktop
}

/** What became of the last command that moves or sizes a window, as screen readers hear it. */
export const announcement = (page: Page) => page.locator('.wos-wm-announcement')

const RECT_POLL_INTERVALS = [50, 100]

/** Where window `id` is once it stopped moving: opening and layout changes animate its position. */
export async function rectOf(page: Page, id: string): Promise<WindowRect> {
  const frame = windowFrame(page, id)
  await expect
    .poll(() => frame.evaluate((el) => el.getAnimations().length), {
      intervals: RECT_POLL_INTERVALS,
    })
    .toBe(0)
  const box = await frame.boundingBox()
  if (!box) throw new Error(`Window ${id} is not drawn`)
  const entries = Object.entries(box).map(([key, value]) => [key, Math.round(value)])
  return Object.fromEntries(entries) as WindowRect
}

/** The window is where `expected` says, once it has got there. */
export async function expectRect(
  page: Page,
  id: string,
  expected: Partial<WindowRect>,
): Promise<void> {
  await expect
    .poll(() => rectOf(page, id), { intervals: RECT_POLL_INTERVALS })
    .toMatchObject(expected)
}

export async function setLayout(
  page: Page,
  desktop: Awaited<ReturnType<typeof loadDesktopModule>>,
  layout: LayoutModeValue,
): Promise<void> {
  await desktop.evaluate((d, mode) => d.setLayoutMode(mode), layout)
  // The frame that has the new layout also has every window in its new place.
  const layer = page.locator('.wos-wm')
  await expect(layer).toHaveAttribute('data-wm-mode', layout)
  await expect(layer).toBeVisible()
}

const ASSETS_DIR = 'dist/assets'
const GPU_REPLAY_EXPORT_RE =
  /\bas\s+createGpuService\b|\bexport\s+(?:async\s+)?function\s+createGpuService\b/
const GPU_REPLAY_PATH_RE = /\/gpu\/replay/

let cachedGpuReplayPaths: readonly string[] | undefined

function gpuReplayAssetPaths(): readonly string[] {
  if (cachedGpuReplayPaths) return cachedGpuReplayPaths
  const matches: string[] = []
  for (const file of readdirSync(ASSETS_DIR)) {
    if (!file.endsWith('.js')) continue
    const source = readFileSync(join(ASSETS_DIR, file), 'utf8')
    if (GPU_REPLAY_EXPORT_RE.test(source)) matches.push(`/assets/${file}`)
  }
  if (matches.length === 0) {
    throw new Error(`No emitted GPU replay chunk exporting createGpuService found in ${ASSETS_DIR}`)
  }
  cachedGpuReplayPaths = matches
  return matches
}

export function isGpuReplayUrl(url: string): boolean {
  if (GPU_REPLAY_PATH_RE.test(url)) return true
  const pathname = url.split(/[?#]/, 1)[0] ?? url
  return gpuReplayAssetPaths().some((assetPath) => pathname.endsWith(assetPath))
}

export interface DesktopModuleApi {
  setLayoutMode(mode: LayoutModeValue): void
  openNewTerminal(): Promise<string | null>
  moveWaylandWindow(windowId: string, outputId: string): Promise<boolean>
  exportClipboard(
    write?: (text: string) => Promise<void>,
  ): Promise<{ ok: boolean; denied?: boolean; text?: string; error?: string }>
  importClipboard(text: string | null): void
  desktopSnapshot(): {
    layout: string
    focusedId: string | null
    windowIds: readonly string[]
    overviewOpen: boolean
    cursorCss: string | null
    cursorHotspot: { x: number; y: number } | null
    imeEnabled: boolean
    popupCount: number
    waylandSurfaces: number
    gpuBindings: number
  }
}

// Read the live desktop module from the production page. No test globals ship.
export async function loadDesktopModule(page: Page) {
  return page.evaluateHandle(async (name) => {
    const path = document
      .querySelector<HTMLMetaElement>(`meta[name="${name}"]`)
      ?.content.split(' ')[0]
    if (!path) throw new Error('Missing Desktop entry')
    const url = new URL(path, location.href).href
    if (!performance.getEntriesByName(url, 'resource').length)
      throw new Error('Desktop module did not load')
    return (await import(url)) as DesktopModuleApi
  }, META_PREFIX + PageLoad.Desktop)
}

export interface CanvasDigest {
  width: number
  height: number
  nonBlack: number
  hash: number
}

/** Counts non-black pixels on a sparse grid and hashes them, so frames can be told apart. */
export async function canvasDigest(page: Page, selector: string): Promise<CanvasDigest> {
  return page.evaluate((sel) => {
    const canvas = document.querySelector<HTMLCanvasElement>(sel)
    if (!canvas || canvas.width === 0 || canvas.height === 0) {
      return { width: 0, height: 0, nonBlack: 0, hash: 0 }
    }
    const probe = document.createElement('canvas')
    probe.width = canvas.width
    probe.height = canvas.height
    const ctx = probe.getContext('2d')!
    ctx.drawImage(canvas, 0, 0)
    const data = ctx.getImageData(0, 0, probe.width, probe.height).data
    let nonBlack = 0
    let hash = 2166136261
    for (let i = 0; i < data.length; i += 16) {
      const r = data[i]!
      const g = data[i + 1]!
      const b = data[i + 2]!
      if (r > 0 || g > 0 || b > 0) nonBlack++
      hash = Math.imul(hash ^ ((r << 16) | (g << 8) | b), 16777619) >>> 0
    }
    return { width: probe.width, height: probe.height, nonBlack, hash }
  }, selector)
}

/**
 * Clicks the first uncovered point of `selector`. Floating windows overlap, so a fixed point can
 * land on another window, and a cascaded window may show only a corner.
 */
async function clickUncovered(page: Page, selector: string) {
  const point = await uncoveredPoint(page, selector)
  if (!point) throw new Error(`${selector} is fully covered`)
  await page.mouse.click(point.x, point.y)
}

/** Probe spacing in CSS pixels: finer than any cascade step, so an exposed corner is found. */
const PROBE_STEP_PX = 8

async function uncoveredPoint(page: Page, selector: string) {
  await page.locator(selector).scrollIntoViewIfNeeded()
  return page.evaluate(
    ({ sel, step }) => {
      // A hit counts inside the target, but not on a control within it, such as a title's close button.
      const hits = (target: Element, hit: Element | null) => {
        const control = hit?.closest('button')
        return Boolean(hit && target.contains(hit) && (!control || control.contains(target)))
      }
      const target = document.querySelector(sel)
      if (!target) return null
      const box = target.getBoundingClientRect()
      for (let y = box.top + step / 2; y < box.bottom; y += step) {
        for (let x = box.left + step / 2; x < box.right; x += step) {
          if (hits(target, document.elementFromPoint(x, y))) return { x, y }
        }
      }
      return null
    },
    { sel: selector, step: PROBE_STEP_PX },
  )
}

/**
 * Focuses a window as a user would: click into a terminal to type in it, or on a Wayland title
 * bar so the client sees no pointer press. A terminal under other windows is raised by its title.
 */
export async function focusWindow(
  page: Page,
  desktop: Awaited<ReturnType<typeof loadDesktopModule>>,
  id: string,
) {
  const frame = `.wos-win[data-window-id="${id}"]`
  const terminal =
    (await page.locator(frame).getAttribute('data-window-kind')) === WindowKind.Terminal
  const body = terminal ? await uncoveredPoint(page, `${frame} .wos-win-body`) : null
  if (body) await page.mouse.click(body.x, body.y)
  else await clickUncovered(page, `${frame} .wos-win-bar`)
  await expect.poll(() => desktop.evaluate((d) => d.desktopSnapshot().focusedId)).toBe(id)
}

export async function openTerminalWindow(
  page: Page,
  desktop: Awaited<ReturnType<typeof loadDesktopModule>>,
): Promise<string> {
  const id = await desktop.evaluate((d) => d.openNewTerminal())
  if (id === null) {
    const state = await sessionState(page)
    const notice = await desktopNotice(page).allTextContents()
    const windows = await desktop.evaluate((d) => d.desktopSnapshot()?.windowIds)
    throw new Error('Terminal did not open: ' + JSON.stringify({ state, notice, windows }))
  }
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/~\n❯$/)
  return id
}

/** No Wayland window, surface, canvas or GPU binding survives its client. */
export async function expectNoWaylandLeaks(
  page: Page,
  desktop: Awaited<ReturnType<typeof loadDesktopModule>>,
): Promise<void> {
  await expect(page.locator('.wayland-window')).toHaveCount(0)
  await expect(page.locator('.wayland-canvas, .wayland-subsurface-canvas')).toHaveCount(0)
  await expect
    .poll(() => desktop.evaluate((d) => d.desktopSnapshot()))
    .toMatchObject({ waylandSurfaces: 0, gpuBindings: 0, popupCount: 0 })
  const ids = await desktop.evaluate((d) => d.desktopSnapshot().windowIds)
  expect(ids.every((id) => id.startsWith('terminal-'))).toBe(true)
}

/** The display worker renders WebGPU, so the engine must offer an adapter inside a Worker. */
export async function hasWorkerWebGpuAdapter(page: Page): Promise<boolean> {
  return page.evaluate(async () => {
    const source =
      'onmessage = async () => postMessage(Boolean(await navigator.gpu?.requestAdapter()))'
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
    const worker = new Worker(url)
    try {
      return await new Promise<boolean>((resolve) => {
        worker.onmessage = (event) => resolve(event.data === true)
        worker.onerror = () => resolve(false)
        worker.postMessage(null)
      })
    } finally {
      worker.terminate()
      URL.revokeObjectURL(url)
    }
  })
}
