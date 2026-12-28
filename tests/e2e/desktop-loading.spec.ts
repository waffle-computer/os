import { expect, type Page } from '@playwright/test'
import { PageLoad } from '../../scripts/update-contract'
import { BootKey } from '../../src/bootloader/contract'
import { ShellMode } from '../../src/shell-mode'
import { entry, watchWallpapers } from './boot-assets'
import { watchResources } from './console-resources'
import { TERMINAL_WASM } from './early'
import { holdAsset, waitForAsset } from './held-asset'
import { navigate } from './navigation'
import { expectNear, PHONE } from './phone'
import { test, WorkspaceProfile } from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })

const OPENING = 'Opening terminal…'
const loading = (page: Page) => page.locator('.desktop-boot')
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
  const view = loading(page)
  await expect(view).toHaveAttribute('aria-hidden', 'true')
  await expect(view).toHaveCSS('pointer-events', 'none')
  await expect(view).toHaveCSS('background-color', 'rgb(13, 15, 20)')
  await expect(view).toHaveCSS('background-image', 'none')
  await expect(view).toHaveText('')
  await expect(view.locator('.waffle-mark')).toHaveCount(1)
  await expect(view.locator('.waffle-mark')).toBeInViewport({ ratio: 1 })
  await expect(view.locator('.boot-track')).toBeInViewport({ ratio: 1 })
  await expect(indicator(page)).toBeVisible()
  await expect(page.locator('.lock-screen, .desktop-layer, .wos-win')).toHaveCount(0)
  await expect(view.locator('.lock-date, .lock-digits, .lock-prompt, .unlock')).toHaveCount(0)
  await expect(view.locator('button, [tabindex], [aria-valuenow]')).toHaveCount(0)
  await expect(page.locator('#terminal textarea')).toBeFocused()
}

/** Measure the stationary indicator so its position never depends on an animation frame. */
async function expectLayout(page: Page) {
  const view = loading(page)
  const { width, height } = page.viewportSize()!
  await expect(view).toHaveCSS('width', width + 'px')
  await expect(view).toHaveCSS('height', height + 'px')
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
  const terminal = await holdAsset(page, TERMINAL_WASM)
  try {
    await page.getByRole('button', { name: /Boot Console/ }).click()
    await waitForAsset(page, terminal)
    await expect(page.locator('main')).toHaveAttribute('data-shell', ShellMode.Console)
    const progress = page.getByRole('status')
    await expect(progress).toHaveText(OPENING)
    await expect(progress).toHaveCSS('clip-path', 'none')
    await expect(loading(page)).toHaveCount(0)
    expect(watched.desktopFiles()).toEqual([])
    expect(wallpapers.size).toBe(0)
  } finally {
    terminal.release()
  }
})

async function checkDesktop(page: Page, motion: boolean) {
  const watched = await watchResources(page)
  const wallpapers = watchWallpapers(page)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await navigate(page, '/?boot=menu')
  await expect(desktop(page)).toBeVisible()
  await watched.expectFirmwareOnly()
  expect(wallpapers.size).toBe(0)
  await page.evaluate((motion) => {
    localStorage.setItem('waffle.desktop.preferences', JSON.stringify({ motion }))
  }, motion)
  const terminal = await holdAsset(page, TERMINAL_WASM)
  const session = await holdAsset(page, '**' + entry(PageLoad.Session))
  try {
    await desktop(page).click()
    await Promise.all([terminal.requested, session.requested])
    await expect(page.locator('#bootloader')).toBeHidden()
    await expectProgress(page, OPENING)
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
    await expectLayout(page)
    await page.keyboard.type('echo waiting')
    await page.keyboard.press('Enter')
    terminal.release()
    await expectProgress(page, 'Booting')
    expect(wallpapers.size).toBe(0)
  } finally {
    terminal.release()
    session.release()
  }
}

test('Desktop centers the mark and stops the indicator when reduced motion is requested', async ({
  page,
}) => {
  await checkDesktop(page, true)
})

test.describe('phone', () => {
  test.use(PHONE)

  test('Desktop scales the mark and keeps the bar still with motion disabled', async ({ page }) => {
    await checkDesktop(page, false)
  })
})

test('failed terminal loading exposes panic and Retry starts a new Desktop attempt', async ({
  page,
}) => {
  const wallpapers = watchWallpapers(page)
  const fail = Promise.withResolvers<void>()
  await page.route(TERMINAL_WASM, async (route) => {
    await fail.promise
    await route.fulfill({ status: 503 })
  })
  try {
    await navigate(page, '/?boot=menu')
    await desktop(page).click()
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
    expect(wallpapers.size).toBe(0)
  } finally {
    retry.release()
  }
})
