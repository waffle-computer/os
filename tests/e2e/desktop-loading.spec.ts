import { expect, type Page } from '@playwright/test'
import { PageLoad } from '../../scripts/update-contract'
import { BootKey } from '../../src/bootloader/contract'
import {
  DEFAULT_WALL,
  entry,
  expectCoveredDesktop,
  holdWallpaperDecode,
  loading,
  SELECTED_WALL,
  selectWallpaper,
  wallpaperGlob,
  watchWallpapers,
} from './boot-assets'
import {
  expectBlankConsole,
  expectConsoleAnnouncement,
  expectFrozenConsoleMenu,
  expectQuietConsole,
  watchConsoleHandoff,
} from './console-handoff'
import { watchResources } from './console-resources'
import { TERMINAL_WASM } from './early'
import { holdAsset, waitForAsset } from './held-asset'
import { navigate } from './navigation'
import { expectNear, PHONE } from './phone'
import { test, WorkspaceProfile } from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })

const OPENING = 'Opening terminal…'
const Scheme = { Light: 'light', Dark: 'dark' } as const
type Scheme = (typeof Scheme)[keyof typeof Scheme]
const indicator = (page: Page) => loading(page).locator('.boot-track > .boot-indicator')
const desktop = (page: Page) => page.getByRole('button', { name: /Boot Desktop/ })

async function expectProgress(page: Page, message: string) {
  const status = page.getByRole('status')
  await expect(status).toHaveCount(1)
  await expect(status).toHaveAttribute('id', 'boot-progress')
  await expect(status).toHaveAttribute('aria-live', 'polite')
  await expect(status).toHaveAttribute('data-booting', '')
  await expect(status).toHaveText(message)
  await expect(status).toHaveCSS('clip-path', 'inset(50%)')
  await expectCoveredDesktop(page)
  const view = loading(page)
  await expect(view).toHaveAttribute('aria-hidden', 'true')
  await expect(view).toHaveCSS('pointer-events', 'none')
  await expect(view).toHaveText('')
  await expect(view.locator('.waffle-mark')).toHaveCount(1)
  await expect(view.locator('.waffle-mark')).toBeInViewport({ ratio: 1 })
  await expect(view.locator('.boot-track')).toBeInViewport({ ratio: 1 })
  await expect(indicator(page)).toBeVisible()
  await expect(page.locator('.lock-screen')).toHaveCount(0)
  await expect(view.locator('.lock-date, .lock-digits, .lock-prompt, .unlock')).toHaveCount(0)
  await expect(view.locator('button, [tabindex], [aria-valuenow]')).toHaveCount(0)
  await expect(page.locator('#terminal textarea')).toBeFocused()
}

/** Measure the stationary indicator so its position never depends on an animation frame. */
async function expectLayout(page: Page) {
  const view = loading(page)
  const { width, height } = page.viewportSize()!
  const mark = (await view.locator('.waffle-mark').boundingBox())!
  const track = (await view.locator('.boot-track').boundingBox())!
  const bar = (await indicator(page).boundingBox())!
  expectNear(mark.x + mark.width / 2, width / 2)
  expectNear(mark.y + mark.height / 2, height * 0.48)
  expectNear(mark.width, Math.min(54, Math.max(46, width * 0.0715)))
  expectNear(mark.width, mark.height)
  expectNear(track.x + track.width / 2, width / 2)
  expectNear(track.y - mark.y - mark.height, 32)
  expectNear(track.width, 132)
  expectNear(track.height, 3)
  expectNear(bar.width, 36)
  expectNear(bar.height, track.height)
  expectNear(bar.y, track.y)
  expectNear(bar.x + bar.width / 2, width / 2)
}

test('F2 and Console keep firmware and terminal progress free of Desktop assets', async ({
  page,
}) => {
  const watched = await watchResources(page)
  const wallpapers = watchWallpapers(page)
  const shared = await holdAsset(page, '**' + entry(PageLoad.Page))
  try {
    await navigate(page, '/', { waitUntil: 'commit' })
    await shared.requested
    await page.keyboard.press(BootKey.Interrupt)
    await expect(desktop(page)).toBeFocused()
    await expect(loading(page)).toHaveCount(0)
    expect(watched.desktopFiles()).toEqual([])
  } finally {
    shared.release()
  }
  const expectClean = await watchConsoleHandoff(page)
  const target = await holdAsset(page, '**' + entry(PageLoad.Console))
  const terminal = await holdAsset(page, TERMINAL_WASM)
  try {
    await page.getByRole('button', { name: /Boot Console/ }).click()
    await target.requested
    await expectFrozenConsoleMenu(page)
    target.release()
    await waitForAsset(page, terminal)
    await expectQuietConsole(page, OPENING)
    await expectBlankConsole(page)
    await expectClean()
    expect(watched.desktopFiles()).toEqual([])
    expect(wallpapers).toEqual([])
  } finally {
    target.release()
    terminal.release()
  }
})

test('automatic Console retires inline F2 to a blank screen when firmware is late', async ({
  page,
}) => {
  const watched = await watchResources(page)
  const wallpapers = watchWallpapers(page)
  const firmware = await holdAsset(page, '**' + entry(PageLoad.Bootloader))
  const shared = await holdAsset(page, '**' + entry(PageLoad.Page))
  const target = await holdAsset(page, '**' + entry(PageLoad.Console))
  const terminal = await holdAsset(page, TERMINAL_WASM)
  try {
    await navigate(page, '/?shell=console', { waitUntil: 'commit' })
    await Promise.all([firmware.requested, shared.requested])
    const boot = page.locator('#bootloader')
    const frame = await boot.locator('.boot-frame').elementHandle()
    const trigger = boot.locator('[data-boot-trigger]')
    await expect(trigger).toBeVisible()
    await expect(trigger).toBeEnabled()
    await expectConsoleAnnouncement(page, { inline: true })
    shared.release()
    await target.requested
    await expect(boot).toHaveAttribute('data-boot-state', 'post')
    expect(await frame.evaluate((node) => node.isConnected)).toBe(true)
    await expect(trigger).toBeDisabled()
    await expect(trigger).toBeHidden()
    await expectConsoleAnnouncement(page, { inline: true })
    await expect(page.locator('main')).not.toHaveAttribute('data-shell')
    await expect(page.locator('#panic')).toBeHidden()
    await page.keyboard.press(BootKey.Interrupt)
    firmware.release()
    await expectBlankConsole(page)
    await expectConsoleAnnouncement(page, { inline: true })
    target.release()
    await waitForAsset(page, terminal)
    await expectQuietConsole(page, OPENING)
    expect(watched.desktopFiles()).toEqual([])
    expect(wallpapers).toEqual([])
  } finally {
    firmware.release()
    shared.release()
    target.release()
    terminal.release()
  }
})

/** Sample the painted diagonal cells. Drawing the source SVG would bypass the splash's CSS filter. */
async function expectWhiteMark(page: Page, colorScheme: Scheme) {
  const mark = loading(page).locator('.waffle-mark')
  await mark.evaluate((image: HTMLImageElement) => image.decode())
  const png = (await mark.screenshot({ scale: 'css' })).toString('base64')
  const samples = await page.evaluate(async (data) => {
    const image = new Image()
    image.src = 'data:image/png;base64,' + data
    await image.decode()
    const { width, height } = image
    const ctx = new OffscreenCanvas(width, height).getContext('2d')!
    ctx.drawImage(image, 0, 0)
    return [1 / 8, 1 / 2, 7 / 8].map((point) =>
      Array.from(
        ctx.getImageData(Math.floor(width * point), Math.floor(height * point), 1, 1).data,
      ),
    )
  }, png)
  const white = [255, 255, 255, 255]
  expect(samples, `Rendered Desktop mark in ${colorScheme} mode`).toEqual([white, white, white])
}

async function checkDesktop(page: Page, motion: boolean, colorScheme: Scheme) {
  const watched = await watchResources(page)
  const wallpapers = watchWallpapers(page)
  await selectWallpaper(page, motion)
  await page.emulateMedia({ colorScheme, reducedMotion: 'no-preference' })
  await navigate(page, '/?boot=menu')
  await expect(desktop(page)).toBeVisible()
  await watched.expectFirmwareOnly()
  expect(wallpapers).toEqual([])
  const image = await holdAsset(page, wallpaperGlob(SELECTED_WALL))
  const decode = await holdWallpaperDecode(page)
  const terminal = await holdAsset(page, TERMINAL_WASM)
  const session = await holdAsset(page, '**' + entry(PageLoad.Session))
  try {
    await desktop(page).click()
    await Promise.all([terminal.requested, session.requested, image.requested])
    await expect(page.locator('#bootloader')).toBeHidden()
    await expectProgress(page, OPENING)
    expect(
      await page.evaluate(
        (scheme) => matchMedia(`(prefers-color-scheme: ${scheme})`).matches,
        colorScheme,
      ),
    ).toBe(true)
    await expectWhiteMark(page, colorScheme)
    await expect(loading(page)).toHaveAttribute('data-motion', String(motion))
    if (motion) {
      await expect(indicator(page)).not.toHaveCSS('animation-name', 'none')
      await expect(indicator(page)).toHaveCSS('animation-iteration-count', 'infinite')
      await expect(indicator(page)).toHaveCSS('animation-play-state', 'running')
      await page.emulateMedia({ reducedMotion: 'reduce' })
    }
    await expect(indicator(page)).toHaveCSS('animation-name', 'none')
    await expectLayout(page)
    // Between the phone and desktop limits, only the mark scales with viewport width.
    await page.setViewportSize({ width: 700, height: 220 })
    await expectCoveredDesktop(page)
    await expectLayout(page)
    await page.keyboard.type('echo waiting')
    await page.keyboard.press('Enter')
    terminal.release()
    await expectProgress(page, 'Booting')
    expect(wallpapers).toEqual([expect.stringContaining(SELECTED_WALL)])
    image.release()
    await decode.decoded()
    await decode.release()
    await expectProgress(page, 'Booting')
    expect(wallpapers).toEqual([expect.stringContaining(SELECTED_WALL)])
  } finally {
    image.release()
    terminal.release()
    session.release()
    await decode.release()
  }
}

test('Desktop centers the mark and stops the indicator when reduced motion is requested', async ({
  page,
}) => {
  await checkDesktop(page, true, Scheme.Light)
})

test.describe('phone', () => {
  test.use(PHONE)

  test('Desktop scales the mark and keeps the bar still with motion disabled', async ({ page }) => {
    await checkDesktop(page, false, Scheme.Dark)
  })
})

test('a corrupt selected image loads only the theme fallback behind the dark splash', async ({
  page,
}) => {
  const wallpapers = watchWallpapers(page)
  await selectWallpaper(page)
  await page.route(wallpaperGlob(SELECTED_WALL), (route) =>
    route.fulfill({ contentType: 'image/webp', body: 'invalid WebP' }),
  )
  const terminal = await holdAsset(page, TERMINAL_WASM)
  try {
    await navigate(page, '/?boot=menu')
    await desktop(page).click()
    await waitForAsset(page, terminal)
    await expect
      .poll(() =>
        page.evaluate(() => {
          const saved = localStorage.getItem('waffle.desktop.preferences')
          return saved && (JSON.parse(saved) as { wall?: string }).wall
        }),
      )
      .toBe(DEFAULT_WALL)
    await expectProgress(page, OPENING)
    expect(wallpapers).toEqual([
      expect.stringContaining(SELECTED_WALL),
      expect.stringContaining(DEFAULT_WALL),
    ])
  } finally {
    terminal.release()
  }
})

test('failed terminal loading exposes panic and Retry while the wallpaper is pending', async ({
  page,
}) => {
  const wallpapers = watchWallpapers(page)
  await selectWallpaper(page)
  const image = await holdAsset(page, wallpaperGlob(SELECTED_WALL))
  try {
    await retryTerminal(page, image.requested)
    expect(new Set(wallpapers).size).toBe(1)
    expect(wallpapers[0]).toContain(SELECTED_WALL)
  } finally {
    image.release()
  }
})

async function retryTerminal(page: Page, requested: Promise<string>) {
  const fail = Promise.withResolvers<void>()
  await page.route(TERMINAL_WASM, async (route) => {
    await fail.promise
    await route.fulfill({ status: 503 })
  })
  try {
    await navigate(page, '/?boot=menu')
    await desktop(page).click()
    await requested
    await expectProgress(page, OPENING)
  } finally {
    fail.resolve()
  }
  const panic = page.locator('#panic')
  await expect(panic).toContainText('Kernel panic: could not open tty1')
  await expect(loading(page)).toHaveCount(0)
  await expect(panic.getByRole('button', { name: /Boot menu/ })).toBeVisible()
  await page.unroute(TERMINAL_WASM)
  const retry = await holdAsset(page, TERMINAL_WASM)
  try {
    await panic.getByRole('button', { name: 'Retry', exact: true }).click()
    await waitForAsset(page, retry)
    await expect(panic).toBeHidden()
    await expectProgress(page, OPENING)
  } finally {
    retry.release()
  }
}
