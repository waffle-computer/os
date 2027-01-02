import assert from 'node:assert/strict'
import { expect, type Page } from '@playwright/test'
import { PageLoad, type Owner } from '../../scripts/update-contract'
import { requiredAssets } from '../required-assets'

export const PROMPT_FILES = /^\/assets\/prompt-files-[\w-]+\.js$/
export const SELECTED_WALL = 'tokyo-night-1-winding-road'
export const DEFAULT_WALL = 'tokyo-night-0-liftoff'
// The picker thumbnail and the full still share the same basename.
const THUMBNAIL_WIDTH = 480
export const wallpaperGlob = (key: string) => '**/' + key + '-*.webp'
export const loading = (page: Page) => page.locator('main > .desktop-boot')

/** The shell may already have a terminal under the cover, but the bars must wait. */
export async function expectCoveredDesktop(page: Page) {
  const splash = loading(page)
  await expect(splash).toBeVisible()
  await expect(splash).toHaveCSS('width', page.viewportSize()!.width + 'px')
  await expect(splash).toHaveCSS('height', page.viewportSize()!.height + 'px')
  await expect(splash).toHaveCSS('background-color', 'rgb(13, 15, 20)')
  await expect(splash).toHaveCSS('background-image', 'none')
  await expect(splash).toHaveCSS('opacity', '1')
  await expect(page.locator('.desktop-controls, .desktop-layer')).toHaveCount(0)
}

export async function expectDesktopAppearance(page: Page) {
  await expect(loading(page)).toHaveCount(0)
  const surface = page.locator('main.waffle-desktop')
  await expect(surface).toBeVisible()
  const appearance = await surface.evaluate((main) => ({
    background: getComputedStyle(main).backgroundImage,
    family: getComputedStyle(main).fontFamily,
    font: document.fonts.check('14px "Geist Variable"', 'Waffle'),
  }))
  expect(appearance.background).toContain(SELECTED_WALL)
  expect(appearance.family).toContain('Geist Variable')
  expect(appearance.font).toBe(true)
  await expect(page.locator('.desktop-controls')).toHaveCount(1)
  await expect(page.locator('.desktop-layer')).toHaveCount(1)
  await expect(page.getByRole('navigation', { name: 'Taskbar' })).toBeVisible()
}

export async function selectWallpaper(page: Page, motion?: boolean) {
  await page.addInitScript(
    (prefs) => {
      localStorage.setItem('waffle.desktop.preferences', JSON.stringify(prefs))
    },
    { wall: SELECTED_WALL, motion },
  )
}

/** Keep the real decoder. Control when Settings receives its successful result. */
export async function holdWallpaperDecode(page: Page) {
  const gate = await page.evaluateHandle((wall) => {
    const decoded = Promise.withResolvers<number>()
    const release = Promise.withResolvers<void>()
    const decode = HTMLImageElement.prototype.decode
    HTMLImageElement.prototype.decode = async function (this: HTMLImageElement) {
      await decode.call(this)
      if (!this.src.includes(wall)) return
      HTMLImageElement.prototype.decode = decode
      decoded.resolve(this.naturalWidth)
      await release.promise
    }
    return { decoded: decoded.promise, release: release.resolve }
  }, SELECTED_WALL)
  return {
    async decoded() {
      expect(await gate.evaluate((g) => g.decoded)).toBeGreaterThan(THUMBNAIL_WIDTH)
    },
    release: () => gate.evaluate((g) => g.release()),
  }
}

/** Count repeated requests as well as requests for other stills and thumbnails. */
export function watchWallpapers(page: Page) {
  const paths: string[] = []
  page.on('request', (request) => {
    const { pathname } = new URL(request.url())
    if (/\.(webp|jpe?g|avif)$/i.test(pathname)) paths.push(pathname)
  })
  return paths
}

export function entry(owner: Owner, dist = 'dist'): string {
  return requiredAssets(dist, owner)[0]!
}

/** The page and firmware load together and share the terminal font stylesheet. */
export function bootStyle(
  owner: typeof PageLoad.Page | typeof PageLoad.Bootloader,
  dist = 'dist',
): string {
  const other = owner === PageLoad.Page ? PageLoad.Bootloader : PageLoad.Page
  const shared = requiredAssets(dist, other)
  const path = requiredAssets(dist, owner).find(
    (file) => file.endsWith('.css') && !shared.includes(file),
  )
  assert(path, `Missing ${owner} stylesheet`)
  return path
}
