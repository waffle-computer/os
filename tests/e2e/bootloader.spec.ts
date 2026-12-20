import { expect, type Page } from '@playwright/test'
import { SHELL_STORAGE_KEY } from '../../src/ui/shell/mode'
import { holdAsset } from './held-asset'
import { navigate } from './navigation'
import { ready, SESSION_MODULE, test, WorkspaceProfile } from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })

const HANG_CAP = 180_000
const DESKTOP_MODULE = /\/assets\/desktop-.*\.js$/
const TERMINAL_WASM = /\/assets\/ghostty-vt-.*\.wasm$/

function desktopButton(page: Page) {
  return page.getByRole('button', { name: /Boot Desktop \(GUI\)/ })
}

function consoleButton(page: Page) {
  return page.getByRole('button', { name: /Boot Console \(\/dev\/console\)/ })
}

test('?boot=menu renders immediately without fetching desktop, ghostty, or session assets', async ({
  page,
}) => {
  const lazyRequests: string[] = []
  page.on('request', (request) => {
    const url = request.url()
    if (DESKTOP_MODULE.test(url) || TERMINAL_WASM.test(url) || SESSION_MODULE.test(url)) {
      lazyRequests.push(url)
    }
  })

  await navigate(page, '/?shell=console&boot=menu')
  const bootloader = page.locator('#bootloader')
  await expect(bootloader).toBeVisible()
  await expect(bootloader).toHaveAttribute('data-boot-state', 'menu')
  await expect(bootloader).toHaveAttribute('data-boot-visible', '1')
  await expect(bootloader).toContainText('WAFFLE OS FIRMWARE')
  await expect(bootloader).toContainText('ABI ')

  const group = page.getByRole('group', { name: 'Boot targets' })
  await expect(group.getByRole('button')).toHaveCount(2)
  await expect(desktopButton(page)).toBeVisible()
  await expect(consoleButton(page)).toBeVisible()
  await expect(consoleButton(page)).toContainText('DEFAULT')
  await expect(consoleButton(page)).toHaveAttribute('data-selected', 'true')
  await expect(desktopButton(page)).not.toHaveAttribute('data-selected', 'true')

  // Opening ?boot=menu never mutates saved preferences or injects forbidden landmarks.
  expect(await page.evaluate((key) => localStorage.getItem(key), SHELL_STORAGE_KEY)).toBeNull()
  await expect(page.locator('header, nav, dialog, [role="alertdialog"]')).toHaveCount(0)
  expect(lazyRequests).toEqual([])
})

test('selecting Console and Desktop from the menu persists mode and cleans the URL', async ({
  page,
}) => {
  test.setTimeout(HANG_CAP)
  await navigate(page, '/?boot=menu')
  await expect(desktopButton(page)).toHaveAttribute('data-selected', 'true')

  await page.keyboard.press('ArrowDown')
  await expect(consoleButton(page)).toHaveAttribute('data-selected', 'true')
  await page.keyboard.press('Enter')

  await ready(page)
  await expect(page.locator('#bootloader')).toBeHidden()
  expect(await page.locator('#bootloader').evaluate((el) => el.childElementCount)).toBe(0)
  await expect(page.locator('main')).toHaveAttribute('data-shell', 'console')
  expect(new URL(page.url()).search).toBe('')
  expect(await page.evaluate((key) => localStorage.getItem(key), SHELL_STORAGE_KEY)).toBe('console')

  // Reloading keeps Console without requiring ?shell=console.
  await page.reload()
  await ready(page)
  await expect(page.locator('main')).toHaveAttribute('data-shell', 'console')

  // Returning via ?boot=menu marks Console as [DEFAULT]; selecting Desktop switches and persists.
  await navigate(page, '/?boot=menu')
  await expect(consoleButton(page)).toContainText('DEFAULT')
  await expect(consoleButton(page)).toHaveAttribute('data-selected', 'true')
  await desktopButton(page).click()

  await ready(page)
  await expect(page.locator('#bootloader')).toBeHidden()
  await expect(page.locator('main')).toHaveAttribute('data-shell', 'desktop')
  expect(new URL(page.url()).search).toBe('')
  expect(await page.evaluate((key) => localStorage.getItem(key), SHELL_STORAGE_KEY)).toBe('desktop')
})

async function expectPhaseAInterrupt(
  page: Page,
  trigger: (page: Page) => Promise<void>,
): Promise<void> {
  test.setTimeout(HANG_CAP)
  const held = await holdAsset(page, '**/assets/desktop-*.js')
  try {
    await navigate(page, '/')
    await held.requested
    await expect(page.locator('#bootloader .boot-frame')).toBeVisible()
    await trigger(page)
    // Menu opens immediately without waiting for the held desktop chunk.
    await expect(desktopButton(page)).toBeVisible()
    await expect(consoleButton(page)).toBeVisible()
  } finally {
    held.release()
  }
  await consoleButton(page).click()
  await ready(page)
  await expect(page.locator('main')).toHaveAttribute('data-shell', 'console')
}

test('Phase A F2 interrupts auto-boot while desktop chunk is held', async ({ page }) => {
  await expectPhaseAInterrupt(page, (active) => active.keyboard.press('F2'))
})

test('Phase A [F2] Boot menu button interrupts auto-boot while desktop chunk is held', async ({
  page,
}) => {
  await expectPhaseAInterrupt(page, (active) => active.locator('[data-boot-trigger]').click())
})

test('POST frame still reveals after 120 ms under prefers-reduced-motion: reduce', async ({
  page,
}) => {
  test.setTimeout(HANG_CAP)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const held = await holdAsset(page, '**/assets/desktop-*.js')
  try {
    await navigate(page, '/?shell=console')
    await held.requested
    const frame = page.locator('#bootloader .boot-frame')
    await expect(frame).toBeVisible()
    const visibility = await frame.evaluate((el) => getComputedStyle(el).visibility)
    expect(visibility).toBe('visible')
  } finally {
    held.release()
  }
  await ready(page)
  await expect(page.locator('#bootloader')).toBeHidden()
})

async function triggerPanic(page: Page): Promise<void> {
  test.setTimeout(HANG_CAP)
  await page.route('**/ghostty-vt-*.wasm', (route) => route.fulfill({ status: 503 }), { times: 1 })
  await navigate(page, '/?shell=console')
  const panic = page.locator('#panic')
  await expect(panic).toBeVisible()
  await expect(panic).toContainText('Kernel panic: could not open tty1')
  await expect(panic).toContainText('Press Enter to retry.')
}

test('#panic opens the firmware menu via button-focused Enter without triggering retry', async ({
  page,
}) => {
  await triggerPanic(page)
  const panic = page.locator('#panic')
  const menuButton = panic.getByRole('button', { name: '[F2] Boot menu' })
  await expect(menuButton).toBeVisible()
  await menuButton.focus()
  await page.keyboard.press('Enter')
  await expect(panic).toBeHidden()
  await expect(consoleButton(page)).toBeVisible()

  await consoleButton(page).click()
  await ready(page)
  await expect(page.locator('#bootloader')).toBeHidden()
})

test('#panic opens the firmware menu via F2 and boots via digit shortcut', async ({ page }) => {
  await triggerPanic(page)
  const panic = page.locator('#panic')
  await page.keyboard.press('F2')
  await expect(panic).toBeHidden()
  await expect(desktopButton(page)).toBeVisible()

  await page.keyboard.press('2')
  await ready(page)
  await expect(page.locator('#bootloader')).toBeHidden()
  await expect(page.locator('main')).toHaveAttribute('data-shell', 'console')
})

test.describe('mobile 390x844 touch layout', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })

  test('fits without horizontal overflow, keeps >= 44px touch targets, and boots on tap', async ({
    page,
  }) => {
    test.setTimeout(HANG_CAP)
    await navigate(page, '/?boot=menu')
    await expect(desktopButton(page)).toBeVisible()
    await expect(consoleButton(page)).toBeVisible()

    const overflow = await page.evaluate(() => {
      const boot = document.getElementById('bootloader')!
      return {
        docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        bootOverflow: boot.scrollWidth > boot.clientWidth,
      }
    })
    expect(overflow).toEqual({ docOverflow: false, bootOverflow: false })

    const desktopBox = await desktopButton(page).boundingBox()
    const consoleBox = await consoleButton(page).boundingBox()
    expect(desktopBox!.height).toBeGreaterThanOrEqual(44)
    expect(consoleBox!.height).toBeGreaterThanOrEqual(44)

    await consoleButton(page).tap()
    await ready(page)
    await expect(page.locator('#bootloader')).toBeHidden()
    await expect(page.locator('main')).toHaveAttribute('data-shell', 'console')
  })
})
