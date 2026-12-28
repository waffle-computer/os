import { expect, type Page } from '@playwright/test'
import { PageLoad } from '../../scripts/update-contract'
import { BootKey } from '../../src/bootloader/contract'
import { ShellMode } from '../../src/shell-mode'
import { entry, watchWallpapers } from './boot-assets'
import { watchResources } from './console-resources'
import { TERMINAL_WASM } from './early'
import { holdAsset, waitForAsset } from './held-asset'
import { navigate } from './navigation'
import { PHONE } from './phone'
import { test, WorkspaceProfile } from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })

const WALL = 'nord-2-station-platform'
const OPENING = 'Opening terminal…'
const loading = (page: Page) => page.locator('.desktop-boot')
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
  await expect(view.locator('.boot-message')).toHaveText(message)
  await expect(view.locator('.boot-message')).toBeInViewport({ ratio: 1 })
  await expect(view.locator('.boot-spinner')).toBeInViewport({ ratio: 1 })
  await expect(page.locator('.lock-screen, .desktop-layer, .wos-win')).toHaveCount(0)
  await expect(view.locator('button, [tabindex], [aria-valuenow]')).toHaveCount(0)
  await expect(view).not.toContainText(/unlock|%/i)
  await expect(page.locator('#terminal textarea')).toBeFocused()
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
  await page.evaluate(
    (prefs) => {
      localStorage.setItem('waffle.desktop.preferences', JSON.stringify(prefs))
    },
    { theme: 'nord', wall: WALL, motion, clock24: false },
  )
  await page.clock.setFixedTime(await page.evaluate(() => new Date(2026, 0, 5, 17, 42).getTime()))
  const terminal = await holdAsset(page, TERMINAL_WASM)
  const session = await holdAsset(page, '**' + entry(PageLoad.Session))
  const still = await holdAsset(page, '**/' + WALL + '*.webp')
  try {
    await desktop(page).click()
    await Promise.all([terminal.requested, session.requested, still.requested])
    await expect(page.locator('#bootloader')).toBeHidden()
    await expectProgress(page, OPENING)
    const view = loading(page)
    await expect(view.locator('.waffle-mark')).toBeInViewport({ ratio: 1 })
    await expect(view).toContainText('Monday, January 5')
    await expect(view.locator('.lock-digits')).toHaveText(/05\s*42/)
    await expect(view.locator('.lock-digits')).toBeInViewport({ ratio: 1 })
    await expect(view).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await expect(view).not.toHaveCSS('background-image', /url\(/)
    still.release()
    await expect(view).toHaveCSS('background-image', new RegExp('linear-gradient.*' + WALL))
    const spinner = view.locator('.boot-spinner')
    if (motion) {
      await expect(spinner).toHaveCSS('animation-iteration-count', 'infinite')
      await page.emulateMedia({ reducedMotion: 'reduce' })
    }
    await expect(spinner).toHaveCSS('animation-name', 'none')
    await page.keyboard.type('echo waiting')
    await page.keyboard.press('Enter')
    terminal.release()
    await expectProgress(page, 'Booting')
    expect(Array.from(wallpapers)).toEqual([expect.stringContaining(WALL)])
  } finally {
    still.release()
    terminal.release()
    session.release()
  }
}

test('Desktop shows the selected wallpaper and follows host status and reduced motion', async ({
  page,
}) => {
  await checkDesktop(page, true)
})

test.describe('phone', () => {
  test.use(PHONE)

  test('Desktop keeps the saved still and clock visible with motion disabled', async ({ page }) => {
    await checkDesktop(page, false)
  })
})

test('failed terminal loading exposes panic and Retry starts a new Desktop attempt', async ({
  page,
}) => {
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
  } finally {
    retry.release()
  }
})
