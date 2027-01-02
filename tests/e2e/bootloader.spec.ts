import { expect, type Locator, type Page } from '@playwright/test'
import { PageLoad, type Owner } from '../../scripts/update-contract'
import { SystemLoad } from '../../src/session/load'
import { Phase } from '../../src/session/state'
import { RecoveryBanner } from '../../src/ui/recovery'
import { SHELL_STORAGE_KEY } from '../../src/ui/shell/mode'
import { requiredAssets } from '../required-assets'
import {
  bootStyle,
  DEFAULT_WALL,
  entry as assetEntry,
  expectCoveredDesktop,
  expectDesktopAppearance,
  holdWallpaperDecode,
  loading,
  SELECTED_WALL,
  selectWallpaper,
  watchWallpapers,
} from './boot-assets'
import { doubleText, expectFramedMenu, expectPlainFrame, repeatResetPress } from './boot-layout'
import { command, runShellCapture, screen } from './console'
import {
  chooseConsoleAfterReset,
  expectConsoleAnnouncement,
  expectFrozenConsoleMenu,
  expectInitialPost,
  watchConsoleHandoff,
} from './console-handoff'
import { FIRST_TERMINAL, windowFrame } from './desktop'
import { TERMINAL_WASM } from './early'
import { holdAsset, holdModule, waitForAsset } from './held-asset'
import { navigate } from './navigation'
import { restingBox } from './phone'
import {
  closeSession,
  confirmBar,
  halted,
  open,
  ready,
  sessionState,
  test,
  WorkspaceProfile,
} from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })

const HANG_CAP = 180_000
const sharedPage = () => '**' + assetEntry(PageLoad.Page)

function desktopButton(page: Page) {
  return page.getByRole('button', { name: /Boot Desktop \(GUI\)/ })
}

function consoleButton(page: Page) {
  return page.getByRole('button', { name: /Boot Console \(\/dev\/console\)/ })
}

function diagnosticsButton(page: Page) {
  return page.getByRole('button', { name: /Diagnostics/ })
}

function resetTargetButton(page: Page) {
  return page.getByRole('button', { name: /Reset workspace/ })
}

function cancelResetButton(page: Page) {
  return page.getByRole('button', { name: /^Cancel$/i })
}

function confirmResetButton(page: Page) {
  return page.getByRole('button', { name: /^Reset \/home\/user$/i })
}

function copyReportButton(page: Page) {
  return page.getByRole('button', { name: /copy report/i })
}

function rerunButton(page: Page) {
  return page.getByRole('button', { name: /re-run/i })
}

function backButton(page: Page) {
  return page.getByRole('button', { name: /back/i })
}

function trackAssetPaths(page: Page): Set<string> {
  const paths = new Set<string>()
  page.on('request', (request) => {
    const { pathname } = new URL(request.url())
    if (pathname.startsWith('/assets/')) paths.add(pathname)
  })
  return paths
}

function expectFirmwareOnly(requests: Set<string>) {
  const allowed = requiredAssets('dist', PageLoad.Bootloader)
  const owners: Owner[] = Object.values(PageLoad)
  const forbidden = owners
    .concat(Object.values(SystemLoad))
    .flatMap((owner) => requiredAssets('dist', owner))
    .filter((path) => !allowed.includes(path))
  expect(forbidden.filter((path) => requests.has(path))).toEqual([])
}

function expectNoDesktop(requests: Set<string>) {
  expect(requests.has(assetEntry(PageLoad.Desktop))).toBe(false)
  expect(requests.has(assetEntry(PageLoad.Presentation))).toBe(false)
}

async function expectMenuLoading(page: Page) {
  const boot = page.locator('#bootloader')
  await expect(boot).toHaveAttribute('data-boot-state', 'menu')
  const note = boot.locator('.boot-note[aria-live="polite"]')
  await expect(note).toHaveText('Loading firmware menu...')
  await expect(note).toBeVisible()
  await expect(note).toHaveCSS('clip-path', 'none')
  await expect(boot.locator('[data-boot-trigger]')).toBeDisabled()
}

test('?boot=menu renders immediately without fetching desktop, ghostty, or session assets', async ({
  page,
}) => {
  const requestedAssets = trackAssetPaths(page)

  const firmware = await holdAsset(page, '**' + assetEntry(PageLoad.Bootloader))
  try {
    await navigate(page, '/?shell=console&boot=menu', { waitUntil: 'commit' })
    await firmware.requested
    await expectMenuLoading(page)
  } finally {
    firmware.release()
  }
  const bootloader = page.locator('#bootloader')
  await expect(bootloader).toBeVisible()
  await expect(bootloader).toHaveAttribute('data-boot-state', 'menu')
  await expect(bootloader.locator('.boot-frame')).toBeVisible()
  await expectFramedMenu(page)
  await expect(bootloader.locator('.boot-hints')).toHaveText([
    /↑↓.*Move/,
    /1-4.*Jump/,
    /Enter.*Select/,
  ])

  const group = page.getByRole('group', { name: /select boot target/i })
  await expect(group.getByRole('button')).toHaveCount(4)
  await expect(desktopButton(page)).toBeVisible()
  await expect(consoleButton(page)).toBeVisible()
  await expect(diagnosticsButton(page)).toBeVisible()
  await expect(diagnosticsButton(page)).toContainText('READ-ONLY')
  await expect(resetTargetButton(page)).toBeVisible()
  await expect(resetTargetButton(page)).toContainText('/home/user')
  await expect(consoleButton(page)).toContainText('DEFAULT')
  await expect(consoleButton(page)).toHaveAttribute('data-selected', 'true')
  await expect(desktopButton(page)).not.toHaveAttribute('data-selected', 'true')

  // Opening ?boot=menu never mutates saved preferences or injects forbidden landmarks.
  expect(await page.evaluate((key) => localStorage.getItem(key), SHELL_STORAGE_KEY)).toBeNull()
  await expect(page.locator('header, nav, dialog, [role="alertdialog"]')).toHaveCount(0)
  expectFirmwareOnly(requestedAssets)
})

test('Diagnostics links to the installed program licenses without booting', async ({ page }) => {
  await navigate(page, '/?boot=menu')
  await diagnosticsButton(page).click()
  await page.getByRole('link', { name: 'Program licenses' }).click()
  await expect(page.getByRole('heading', { name: 'Program licenses' })).toBeVisible()
  await page.getByRole('link', { name: 'sed-NOTICES.txt', exact: true }).click()
  await expect(page.locator('body')).toContainText('GNU sed')
})

test('Diagnostics runs read-only probes without creating OPFS files or acquiring locks, supports Copy/Re-run/Esc', async ({
  page,
}) => {
  const requestedAssets = trackAssetPaths(page)

  await page.addInitScript(() => {
    const copied: string[] = []
    ;(globalThis as Record<string, unknown>).__copiedReports = copied
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied.push(text)
        },
      },
    })
  })

  await navigate(page, '/?boot=menu')
  await expect(diagnosticsButton(page)).toBeVisible()

  // Record OPFS entries before entering Diagnostics (fresh persistent context starts empty).
  const beforeEntries = await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory()
    const names: string[] = []
    for await (const name of root.keys()) names.push(name)
    return names
  })
  expect(beforeEntries).toEqual([])

  // Open Diagnostics via digit shortcut '3'.
  await page.keyboard.press('3')
  const bootloader = page.locator('#bootloader')
  await expect(bootloader).toHaveAttribute('data-boot-view', 'diagnostics')
  await expect(bootloader.getByRole('group', { name: 'Diagnostics' })).toBeVisible()
  await expectPlainFrame(page)
  await expect(bootloader).toContainText('ABI ')
  await expect(copyReportButton(page)).toBeEnabled()

  // Verify the live probes and the versions supplied by the build.
  const probeRow = (name: string) =>
    bootloader.locator('.boot-diag-table tr', {
      has: page.locator('td:first-child', { hasText: name }),
    })
  await expect(probeRow('Secure context')).toContainText('PASS')
  await expect(probeRow('Cross-origin isolated')).toContainText('PASS')
  await expect(probeRow('SharedArrayBuffer')).toContainText('PASS')
  await expect(probeRow('WebAssembly & Workers')).toContainText('PASS')
  await expect(probeRow('WebGPU').locator('[data-probe-status]')).toHaveText(/^(PASS|FALLBACK)$/)
  await expect(probeRow('OPFS root')).toContainText('PASS')
  await expect(probeRow('Web Locks API')).toContainText('PASS')
  await expect(probeRow('Web Locks API')).toContainText('available (not acquired)')
  await expect(probeRow('Runtime / Ghostty')).toContainText('INFO')
  await expect(probeRow('Runtime / Ghostty')).toContainText(/\d+\.\d+\.\d+ \/ \d+\.\d+\.\d+/)
  await expect(probeRow('Programs release')).toContainText('ABI ')

  // Verify strictly zero OPFS files created, zero Waffle locks held, and zero shell chunks loaded.
  const afterState = await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory()
    const names: string[] = []
    for await (const name of root.keys()) names.push(name)
    const locks = (await navigator.locks?.query?.()) ?? { held: [], pending: [] }
    const heldNames = (locks.held ?? []).map((lock) => lock.name ?? '')
    return { names, heldNames }
  })
  expect(afterState.names).toEqual([])
  expect(afterState.heldNames.some((name) => name.includes('waffle-os-running'))).toBe(false)
  expectFirmwareOnly(requestedAssets)

  // Digit keys 1 and 2 are disabled inside Diagnostics.
  await page.keyboard.press('1')
  await page.keyboard.press('2')
  await expect(bootloader).toHaveAttribute('data-boot-view', 'diagnostics')
  expectFirmwareOnly(requestedAssets)

  // Press 'c' to copy plain-text ASCII report.
  await page.keyboard.press('c')
  await expect(bootloader.locator('.boot-status')).toHaveText('Report copied')
  const copiedText = await page.evaluate(
    () => ((globalThis as Record<string, unknown>).__copiedReports as string[])[0] ?? '',
  )
  expect(copiedText).toMatch(/^[\n\x20-\x7e]+$/)
  expect(copiedText).toContain('WAFFLE OS DIAGNOSTICS')
  expect(copiedText).toContain('OPFS root')
  expect(copiedText).toContain('Programs release')
  expect(copiedText).not.toContain('?boot=')

  // Press 'r' to re-run probes.
  await page.keyboard.press('r')
  await expect(copyReportButton(page)).toBeEnabled()
  await expect(probeRow('OPFS root')).toContainText('PASS')
  await expect(bootloader.locator('.boot-status')).toHaveText('')

  // Press 'Esc' to return to root menu with focus restored to [3] Diagnostics.
  await page.keyboard.press('Escape')
  await expect(bootloader).toHaveAttribute('data-boot-view', 'root')
  await expect(diagnosticsButton(page)).toBeFocused()
  await expect(diagnosticsButton(page)).toHaveAttribute('data-selected', 'true')
})

test('selecting Console and Desktop from the menu persists mode and cleans the URL', async ({
  page,
}) => {
  test.setTimeout(HANG_CAP)
  const requests = trackAssetPaths(page)
  await navigate(page, '/?boot=menu')
  await expect(desktopButton(page)).toHaveAttribute('data-selected', 'true')

  await page.keyboard.press('ArrowDown')
  await expect(consoleButton(page)).toHaveAttribute('data-selected', 'true')
  // A manual selection starts both imports together.
  const shared = await holdAsset(page, sharedPage())
  try {
    const target = page.waitForRequest('**' + assetEntry(PageLoad.Console))
    await page.keyboard.press('Enter')
    await Promise.all([shared.requested, target])
    await expectFrozenConsoleMenu(page)
  } finally {
    shared.release()
  }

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

  expectNoDesktop(requests)

  // Returning via ?boot=menu marks Console as DEFAULT; selecting Desktop switches and persists.
  await navigate(page, '/?boot=menu')
  await expect(consoleButton(page)).toContainText('DEFAULT')
  await expect(consoleButton(page)).toHaveAttribute('data-selected', 'true')
  await desktopButton(page).click()

  await ready(page)
  expect(requests.has(assetEntry(PageLoad.Desktop))).toBe(true)
  expect(requests.has(assetEntry(PageLoad.Presentation))).toBe(true)
  await expect(page.locator('#bootloader')).toBeHidden()
  await expect(page.locator('main')).toHaveAttribute('data-shell', 'desktop')
  expect(new URL(page.url()).search).toBe('')
  expect(await page.evaluate((key) => localStorage.getItem(key), SHELL_STORAGE_KEY)).toBe('desktop')

  await page.reload()
  await ready(page)
  await expect(page.locator('main')).toHaveAttribute('data-shell', 'desktop')
})

test('Halted banner shows [Boot] first and [Boot menu] second, and [Boot menu] shuts down cleanly into ?boot=menu', async ({
  page,
}) => {
  test.setTimeout(HANG_CAP)
  await open(page, '/?shell=console')
  await page.keyboard.type('poweroff')
  await page.keyboard.press('Enter')
  await halted(page)

  const banner = confirmBar(page, 'halted')
  const buttons = banner.getByRole('button')
  await expect(buttons).toHaveCount(2)
  await expect(buttons.nth(0)).toHaveText('Boot')
  await expect(buttons.nth(1)).toHaveText('Boot menu')

  await buttons.nth(1).click()
  const bootloader = page.locator('#bootloader')
  await expect(bootloader).toBeVisible()
  await expect(bootloader).toHaveAttribute('data-boot-state', 'menu')
  expect(new URL(page.url()).searchParams.get('boot')).toBe('menu')

  // Menu targets work cleanly after returning from a halted shell.
  await consoleButton(page).click()
  await ready(page)
  await expect(bootloader).toBeHidden()
  await expect(page.locator('main')).toHaveAttribute('data-shell', 'console')
})

async function expectPhaseAInterrupt(
  page: Page,
  trigger: (page: Page) => Promise<void>,
): Promise<void> {
  test.setTimeout(HANG_CAP)
  const requests = trackAssetPaths(page)
  const held = await holdAsset(page, sharedPage())
  try {
    // WebKit and Firefox fire `load` only once the scripts that the page names have arrived.
    await navigate(page, '/', { waitUntil: 'commit' })
    await held.requested
    await expect(page.locator('#bootloader .boot-frame')).toBeVisible()
    await trigger(page)
    // Menu opens immediately without waiting for the shared page.
    await expect(desktopButton(page)).toBeFocused()
    await expect(consoleButton(page)).toBeVisible()
  } finally {
    held.release()
  }
  await consoleButton(page).click()
  await ready(page)
  await expect(page.locator('main')).toHaveAttribute('data-shell', 'console')
  expectNoDesktop(requests)
}

test('Phase A F2 interrupts auto-boot while the shared page is held', async ({ page }) => {
  await expectPhaseAInterrupt(page, (active) => active.keyboard.press('F2'))
})

test('Phase A [F2] Boot menu button interrupts auto-boot while the shared page is held', async ({
  page,
}) => {
  await expectPhaseAInterrupt(page, (active) => active.locator('[data-boot-trigger]').click())
})

test('POST and its interrupt work before the entry module arrives', async ({ page }) => {
  const entry = await holdAsset(page, '**/assets/index-*.js')
  const requestedAssets = trackAssetPaths(page)
  try {
    await navigate(page, '/', { waitUntil: 'commit' })
    await entry.requested
    await expectInitialPost(page)
    const frame = page.locator('#bootloader .boot-frame')
    await expect(frame).toBeVisible()
    await expectPlainFrame(page)
    const trigger = frame.locator('[data-boot-trigger]')
    await page.keyboard.press('Tab')
    await expect(trigger).toBeFocused()
    await expect(trigger).toHaveCSS('outline-style', 'solid')
    await page.keyboard.press('Control+F2')
    await expectInitialPost(page)
    await page.keyboard.press('F2')
    await expectMenuLoading(page)
  } finally {
    entry.release()
  }
  await expect(desktopButton(page)).toBeFocused()
  await expectFramedMenu(page)
  expectFirmwareOnly(requestedAssets)
})

// WebKit can withhold animation frames while imports are held. Check stability and the hit
// target without waiting for the frames that locator.tap() needs.
async function tapDuringLoad(button: Locator) {
  await expect(button).toBeVisible()
  await expect(button).toBeEnabled()
  const box = await restingBox(button)
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  const hit = await button.evaluate(
    (el, { x, y }) => el.contains(document.elementFromPoint(x, y)),
    point,
  )
  expect(hit).toBe(true)
  await button.page().touchscreen.tap(point.x, point.y)
}

async function checkInterruptedMenu(page: Page) {
  await diagnosticsButton(page).click()
  await expect(copyReportButton(page)).toBeEnabled()
  await page.keyboard.press('Escape')
  await expect(diagnosticsButton(page)).toBeFocused()
  await expect(page.locator('main')).not.toHaveAttribute('data-shell')
}

async function interruptRetry(page: Page, touch: boolean) {
  const firmware = await holdAsset(page, '**' + assetEntry(PageLoad.Bootloader))
  const requests = trackAssetPaths(page)
  const host = await holdAsset(page, sharedPage())
  const boot = page.locator('#bootloader')
  const panic = page.locator('#panic')
  try {
    // Fail the stylesheet once. While the document is loading, WebKit can reuse a 503
    // on Retry without making another request, even after the route has expired.
    await page.route(
      '**' + bootStyle(PageLoad.Page),
      (route) => route.fulfill({ status: 503, headers: { 'Cache-Control': 'no-store' } }),
      { times: 1 },
    )
    await navigate(page, '/', { waitUntil: 'commit' })
    await Promise.all([firmware.requested, host.requested])
    await expect(panic).toContainText('Could not load the selected interface')
    await expect(boot).toBeHidden()

    // Retry with a different saved choice while the shared script is still pending.
    await page.evaluate((key) => localStorage.setItem(key, 'console'), SHELL_STORAGE_KEY)
    if (touch) await tapDuringLoad(panic.getByRole('button', { name: 'Retry', exact: true }))
    else await page.keyboard.press('Enter')
    await expect(panic).toBeHidden()
    await expect(boot).toHaveAttribute('data-boot-state', 'post')
    const frame = boot.locator('.boot-frame')
    await expectPlainFrame(page)
    await expectConsoleAnnouncement(page, { inline: true })
    const interrupt = frame.locator('[data-boot-trigger]')
    await expect(interrupt).toBeEnabled()
    if (touch) await tapDuringLoad(interrupt)
    else await page.keyboard.press('F2')
    await expectMenuLoading(page)
    const response = page.waitForResponse(sharedPage())
    host.release()
    await (await response).finished()
  } finally {
    host.release()
    firmware.release()
  }
  await expect(consoleButton(page)).toBeFocused()
  await checkInterruptedMenu(page)
  expectNoDesktop(requests)
  expect(requests.has(assetEntry(PageLoad.Console))).toBe(false)
}

test('Enter retries POST and F2 interrupts it while firmware is still loading', async ({
  page,
}) => {
  await interruptRetry(page, false)
})

test('the POST selection survives a late page import without starting the OS', async ({ page }) => {
  const requests = trackAssetPaths(page)
  const held = await holdAsset(page, sharedPage())
  const boot = page.locator('#bootloader')
  try {
    await navigate(page, '/', { waitUntil: 'commit' })
    await held.requested
    await expect(desktopButton(page)).toHaveAttribute('data-selected', 'true')
    await expect(boot).toHaveAttribute('data-boot-state', 'post')
    await expect(boot).toContainText('Starting Desktop')
    await page.keyboard.press('ArrowDown')
    await expect(consoleButton(page)).toBeFocused()
    await expect(boot).toHaveAttribute('data-boot-state', 'menu')
    const response = page.waitForResponse(sharedPage())
    held.release()
    await (await response).finished()
    await checkInterruptedMenu(page)
    expectNoDesktop(requests)
    expect(await page.evaluate((key) => localStorage.getItem(key), SHELL_STORAGE_KEY)).toBeNull()
    expect(await page.evaluate(async () => (await navigator.locks.query()).held)).toEqual([])
  } finally {
    held.release()
  }
})

test('a late Desktop import cannot replace Console after Retry', async ({ page }) => {
  test.setTimeout(HANG_CAP)
  const desktop = '**' + assetEntry(PageLoad.Desktop)
  const held = await holdAsset(page, desktop)
  try {
    await page.route('**' + assetEntry(PageLoad.Presentation), (route) =>
      route.fulfill({ status: 503 }),
    )
    await navigate(page, '/', { waitUntil: 'commit' })
    await held.requested
    await expect(page.locator('#panic')).toContainText('Could not load the selected interface')
    await page.evaluate((key) => localStorage.setItem(key, 'console'), SHELL_STORAGE_KEY)
    const selected = page.waitForRequest('**' + assetEntry(PageLoad.Console))
    await page.keyboard.press('Enter')
    await selected
    const response = page.waitForResponse(desktop)
    held.release()
    await (await response).finished()
  } finally {
    held.release()
  }
  await ready(page)
  await expect(page.locator('main')).toHaveAttribute('data-shell', 'console')
  await expect(page.locator('#panic')).toBeHidden()
})

test('automatic Console shows POST under reduced motion and never fetches the desktop presentation', async ({
  page,
}) => {
  test.setTimeout(HANG_CAP)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const requests = trackAssetPaths(page)
  const held = await holdAsset(page, sharedPage())
  const target = await holdAsset(page, '**' + assetEntry(PageLoad.Console))
  try {
    await navigate(page, '/?shell=console', { waitUntil: 'commit' })
    await held.requested
    const frame = page.locator('#bootloader .boot-frame')
    await expect(frame).toBeVisible()
    await expect(consoleButton(page)).toHaveAttribute('data-selected', 'true')
    await expect(frame.locator('[data-boot-trigger]')).toBeEnabled()
    await expectConsoleAnnouncement(page)
    const expectClean = await watchConsoleHandoff(page)
    held.release()
    await target.requested
    await expectFrozenConsoleMenu(page)
    await page.keyboard.press('F2')
    await expectFrozenConsoleMenu(page)
    target.release()
    await ready(page)
    await expectClean()
  } finally {
    held.release()
    target.release()
  }
  await expect(page.locator('#bootloader')).toBeHidden()
  expectNoDesktop(requests)
})

test('automatic Desktop retires F2 before loading the two Desktop entries together', async ({
  page,
}) => {
  test.setTimeout(HANG_CAP)
  const desktop = await holdAsset(page, '**' + assetEntry(PageLoad.Desktop))
  const presentation = await holdAsset(page, '**' + assetEntry(PageLoad.Presentation))
  try {
    await navigate(page, '/', { waitUntil: 'commit' })
    await Promise.all([desktop.requested, presentation.requested])
    const boot = page.locator('#bootloader')
    await expect(boot.locator('[data-boot-trigger]')).toBeDisabled()
    await page.keyboard.press('F2')
    await expect(boot).toHaveAttribute('data-boot-state', 'post')
    await expect(boot.locator('.boot-note')).toHaveText('Loading Desktop…')
    await expect(page.locator('main')).not.toHaveAttribute('data-shell')
  } finally {
    desktop.release()
    presentation.release()
  }
  await ready(page)
  await expect(page.locator('main')).toHaveAttribute('data-shell', 'desktop')
})

/** Stall the presentation only long enough to observe the real wallpaper decode. */
async function openWithPendingWallpaper(page: Page) {
  const presentation = await holdAsset(page, '**' + assetEntry(PageLoad.Presentation))
  try {
    await navigate(page, '/', { waitUntil: 'commit' })
    await presentation.requested
    return await holdWallpaperDecode(page)
  } finally {
    presentation.release()
  }
}

test('default boot shows real terminal startup and runs a command in the first Desktop shell', async ({
  page,
}) => {
  test.setTimeout(HANG_CAP)
  const wallpapers = watchWallpapers(page)
  await selectWallpaper(page)
  const wasm = await holdAsset(page, TERMINAL_WASM)
  const decode = await openWithPendingWallpaper(page)
  try {
    await waitForAsset(page, wasm)
    await expect(loading(page).locator('.boot-track > .boot-indicator')).toBeVisible()
    await expect(page.getByRole('status')).toHaveText('Opening terminal…')
    await expect(page.locator('#bootloader')).toBeHidden()
    await expect(page.locator('main')).toHaveAttribute('data-shell', 'desktop')
    await expect(windowFrame(page, FIRST_TERMINAL)).toHaveCount(0)
    await expect(page.locator('#terminal textarea')).toBeFocused()
    await page.keyboard.type('echo "early  input"')
    await page.keyboard.press('Enter')
    await decode.decoded()
    expect(wallpapers).toEqual([expect.stringContaining(SELECTED_WALL)])
    wasm.release()
    // The PTY can take typing before the desktop is ready to paint.
    await ready(page)
    await expect.poll(() => screen(page)).toContain('\nearly  input\n')
    await expect(page.locator('#boot-progress')).not.toHaveAttribute('data-booting')
    await expectCoveredDesktop(page)
    await expect(windowFrame(page, FIRST_TERMINAL).locator('textarea')).toBeFocused()
  } finally {
    wasm.release()
    await decode.release()
  }
  await expectDesktopAppearance(page)
  await expect(page.locator('.wos-terminal-window')).toHaveCount(1)
  await expect(windowFrame(page, FIRST_TERMINAL)).toBeVisible()
  await expect(page.locator('#console')).toBeHidden()
  await expect(windowFrame(page, FIRST_TERMINAL).locator('textarea')).toBeFocused()
  await command(page, 'pwd', '/home/user')
  expect((await screen(page)).match(/^early  input$/gm)).toHaveLength(1)
  expect(new Set(wallpapers).size).toBe(1)
})

test('a blocked workspace offers host recovery without presenting a sample desktop', async ({
  page,
}) => {
  test.setTimeout(HANG_CAP)
  const wallpapers = watchWallpapers(page)
  await page.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined }))
  await navigate(page, '/')
  const failure = confirmBar(page, RecoveryBanner.Error)
  await expect(failure.getByRole('button', { name: 'Retry' })).toBeVisible()
  await expect(page.locator('#bootloader')).toBeHidden()
  await expect(page.locator('#boot-progress')).not.toHaveAttribute('data-booting')
  await expect(page.locator('main.waffle-desktop, .wos-win, .desktop-boot')).toHaveCount(0)
  await expect(page.locator('.wos-system-log')).toBeVisible()
  const state = await sessionState(page)
  expect(state.phase).toBe(Phase.Failed)
  expect(state.message).toBeTruthy()
  await expect(failure).toContainText(state.message!)
  const retry = failure.getByRole('button', { name: 'Retry' })
  const original = await retry.elementHandle()
  await retry.click()
  await page.waitForFunction((button) => !button.isConnected, original)
  await expect(retry).toBeVisible()
  await expect(page.locator('.desktop-boot')).toHaveCount(0)
  await expect(failure).toContainText(state.message!)
  expect((await sessionState(page)).phase).toBe(Phase.Failed)
  expect(new Set(wallpapers).size).toBe(1)
  expect(wallpapers[0]).toContain(DEFAULT_WALL)
})

async function triggerPanic(page: Page): Promise<void> {
  test.setTimeout(HANG_CAP)
  const emulator = '**/ghostty-vt-*.wasm'
  await page.route(emulator, (route) => route.fulfill({ status: 503 }))
  await navigate(page, '/?shell=console')
  const panic = page.locator('#panic')
  await expect(panic).toBeVisible()
  await expect(panic).toContainText('Kernel panic: could not open tty1')
  await expect(panic).toContainText('Press Enter to retry.')
  await expect(panic.getByRole('button', { name: 'Retry', exact: true })).toBeVisible()
  await page.unroute(emulator)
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

test('a repeated click on Reset workspace stays on the confirmation screen', async ({ page }) => {
  const requests = trackAssetPaths(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  await navigate(page, '/?boot=menu')
  await repeatResetPress(page, false)
  expectFirmwareOnly(requests)
  await page.keyboard.press('Escape')
  await expect(resetTargetButton(page)).toBeFocused()
})

test('Firmware Reset deletes /home/user files, keeps installed system programs intact, and navigates cleanly to Console', async ({
  page,
}) => {
  test.setTimeout(HANG_CAP)

  await open(page, '/?shell=console')
  await command(
    page,
    'echo RESET_MARKER > /home/user/marker.txt && cat /home/user/marker.txt',
    'RESET_MARKER',
  )
  await closeSession(page)

  await navigate(page, '/?boot=menu')
  const bootloader = page.locator('#bootloader')
  await expect(resetTargetButton(page)).toBeVisible()

  await page.keyboard.press('4')
  await expect(bootloader).toHaveAttribute('data-boot-view', 'reset')
  await expect(bootloader.getByRole('heading')).toHaveText('CONFIRM WORKSPACE RESET')
  await expectPlainFrame(page)
  await expect(bootloader).toContainText('Deletes all files in /home/user.')
  await expect(cancelResetButton(page)).toBeFocused()
  await expect(confirmResetButton(page)).not.toBeFocused()

  await confirmResetButton(page).click()
  await expect(bootloader).toContainText('OK: /home/user reset.', { timeout: 60_000 })

  await chooseConsoleAfterReset(page)
  await ready(page)
  await expect(bootloader).toBeHidden()
  await expect(page.locator('main')).toHaveAttribute('data-shell', 'console')
  expect(new URL(page.url()).search).toBe('')

  const check = await runShellCapture(
    page,
    'test ! -e /home/user/marker.txt && echo MARKER_GONE && jq -n 42 && bash --version | head -n 1',
  )
  expect(check.code).toBe(0)
  expect(check.stdout).toContain('MARKER_GONE')
  expect(check.stdout).toContain('42')
  expect(check.stdout).toContain('GNU bash')
})

test('Firmware Reset reports Following when another tab leads and leaves its /home/user files untouched', async ({
  context,
  page,
}) => {
  test.setTimeout(HANG_CAP)

  await open(page, '/?shell=console')
  await command(
    page,
    'echo KEEP_SAFE > /home/user/keep.txt && cat /home/user/keep.txt',
    'KEEP_SAFE',
  )

  const tab2 = await context.newPage()
  try {
    await navigate(tab2, '/?boot=menu')
    const bootloader = tab2.locator('#bootloader')
    await expect(resetTargetButton(tab2)).toBeVisible()

    await resetTargetButton(tab2).click()
    await expect(bootloader).toHaveAttribute('data-boot-view', 'reset')
    await confirmResetButton(tab2).click()

    await expect(bootloader).toContainText(
      "Waffle OS is running in another tab. Close other tabs or run 'reset' inside the running shell.",
      { timeout: 60_000 },
    )
    await expect(tab2.getByRole('button', { name: /^Back to menu$/i })).toBeVisible()
  } finally {
    await tab2.close()
  }

  const check = await runShellCapture(page, 'cat /home/user/keep.txt')
  expect(check.code).toBe(0)
  expect(check.stdout.trim()).toBe('KEEP_SAFE')
})

test('holding Enter across Reset settlement does not auto-activate Boot Desktop until a fresh press', async ({
  page,
}) => {
  test.setTimeout(HANG_CAP)
  await navigate(page, '/?boot=menu')
  await resetTargetButton(page).click()
  await expect(cancelResetButton(page)).toBeFocused()

  const confirm = confirmResetButton(page)
  await confirm.focus()
  await expect(confirm).toBeFocused()

  // Hold Enter down on Reset /home/user and send repeated Enter keydowns after settlement.
  await page.keyboard.down('Enter')
  const bootDesktop = page.getByRole('button', { name: /^Boot Desktop$/i })
  await expect(page.locator('#bootloader')).toContainText('OK: /home/user reset.', {
    timeout: 60_000,
  })
  await expect(bootDesktop).toBeFocused()

  // Dispatch repeated Enter keydowns (simulating key auto-repeat while Enter remains held).
  await page.keyboard.down('Enter')
  await page.keyboard.down('Enter')
  await expect(page.locator('#bootloader')).toContainText('OK: /home/user reset.')
  expect(new URL(page.url()).searchParams.get('boot')).toBe('menu')
  await expect(bootDesktop).toBeFocused()

  // Releasing and pressing Enter fresh activates Boot Desktop cleanly.
  await page.keyboard.up('Enter')
  await page.keyboard.press('Enter')
  await ready(page)
  await expect(page.locator('#bootloader')).toBeHidden()
  expect(new URL(page.url()).searchParams.has('boot')).toBe(false)
})

async function expectPhonePost(page: Page) {
  // Keep the inline POST on screen while allowing the document and its fonts to finish loading.
  await page.route(
    '**/assets/index-*.js',
    (route) =>
      route.fulfill({
        contentType: 'text/javascript',
        headers: { 'Cache-Control': 'no-store' },
        body: '',
      }),
    { times: 1 },
  )
  await navigate(page, '/')
  await expectInitialPost(page)
  await expectPlainFrame(page)
  await page.locator('[data-boot-trigger]').tap()
  await expectMenuLoading(page)
}

test.describe('mobile 390x844 touch layout', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })

  for (const colorScheme of ['light', 'dark'] as const) {
    test(`firmware has one framed list, legible labels and plain controls in ${colorScheme} mode`, async ({
      page,
    }) => {
      await page.emulateMedia({ colorScheme })
      await expectPhonePost(page)
      await navigate(page, '/?boot=menu')
      await expect(desktopButton(page)).toBeVisible()
      await expectFramedMenu(page)
      await expect(page.locator('.boot-touch-hint')).toBeVisible()
      await page.setViewportSize({ width: 320, height: 568 })
      await expectFramedMenu(page)
      await doubleText(page)
      await expectFramedMenu(page, false)
      await page.setViewportSize({ width: 390, height: 844 })
      await diagnosticsButton(page).tap()
      await expect(copyReportButton(page)).toBeVisible()
      await expect(copyReportButton(page)).toBeEnabled()
      await expectPlainFrame(page)
      await backButton(page).tap()
      await resetTargetButton(page).tap()
      await expect(cancelResetButton(page)).toBeVisible()
      await expect(cancelResetButton(page)).toBeFocused()
      await expectPlainFrame(page)
    })
  }

  test('repeated taps miss Reset even with a scrolled list and enlarged text', async ({ page }) => {
    const requests = trackAssetPaths(page)
    await navigate(page, '/?boot=menu')
    await repeatResetPress(page, true)
    await cancelResetButton(page).tap()
    await expect(resetTargetButton(page)).toBeFocused()
    await page.setViewportSize({ width: 320, height: 220 })
    await doubleText(page)
    await repeatResetPress(page, true)
    expectFirmwareOnly(requests)
    await expectPlainFrame(page)
    await cancelResetButton(page).tap()
    await expect(resetTargetButton(page)).toBeFocused()
  })

  test('a tap retries POST and its touch interrupt works while firmware is still loading', async ({
    page,
  }) => {
    await interruptRetry(page, true)
  })

  test('the first POST touch target stays in place through the menu handoff', async ({ page }) => {
    const entry = await holdAsset(page, '**/assets/index-*.js')
    const host = await holdModule(page, sharedPage())
    try {
      await navigate(page, '/', { waitUntil: 'commit' })
      await entry.requested
      const trigger = page.locator('[data-boot-trigger]')
      await expect(trigger).toBeVisible()
      const first = (await trigger.boundingBox())!
      expect(first.height).toBeGreaterThanOrEqual(45)
      entry.release()
      await host.started
      const desktop = desktopButton(page)
      await expect(desktop).toBeVisible()
      await page.evaluate(() => document.fonts.ready.then(() => {}))
      expect(await trigger.boundingBox()).toMatchObject({ y: first.y, height: first.height })
      const row = (await desktop.boundingBox())!
      await page.touchscreen.tap(first.x + first.width / 2, first.y + 2)
      await expect(desktop).toBeFocused()
      await expect(trigger).toHaveCount(0)
      expect((await desktop.boundingBox())!.y).toBe(row.y)
    } finally {
      entry.release()
      host.release()
    }
  })

  test('a tap near the edge of a POST row still opens that target', async ({ page }) => {
    const held = await holdAsset(page, sharedPage())
    try {
      await navigate(page, '/', { waitUntil: 'commit' })
      await held.requested
      const diagnostics = diagnosticsButton(page)
      await expect(diagnostics).toBeVisible()
      const bounds = (await diagnostics.boundingBox())!
      await page.touchscreen.tap(bounds.x + bounds.width / 2, bounds.y + 2)
      await expect(copyReportButton(page)).toBeEnabled()
      await expect(page.locator('main')).not.toHaveAttribute('data-shell')
    } finally {
      held.release()
    }
  })

  test('fits without horizontal overflow, pins Diagnostics copy status in viewport, keeps >= 45px touch targets in Menu/Diagnostics/Reset, and boots on tap', async ({
    page,
  }) => {
    test.setTimeout(HANG_CAP)
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async () => {} },
      })
    })
    await navigate(page, '/?boot=menu')
    await expect(desktopButton(page)).toBeVisible()
    await expect(consoleButton(page)).toBeVisible()
    await expect(diagnosticsButton(page)).toBeVisible()
    await expect(resetTargetButton(page)).toBeVisible()

    const checkNoOverflow = () =>
      page.evaluate(() => {
        const boot = document.getElementById('bootloader')!
        return {
          docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          bootOverflow: boot.scrollWidth > boot.clientWidth,
        }
      })

    expect(await checkNoOverflow()).toEqual({ docOverflow: false, bootOverflow: false })

    const desktopBox = await desktopButton(page).boundingBox()
    const consoleBox = await consoleButton(page).boundingBox()
    const diagBox = await diagnosticsButton(page).boundingBox()
    const resetBox = await resetTargetButton(page).boundingBox()
    expect(desktopBox!.height).toBeGreaterThanOrEqual(45)
    expect(consoleBox!.height).toBeGreaterThanOrEqual(45)
    expect(diagBox!.height).toBeGreaterThanOrEqual(45)
    expect(resetBox!.height).toBeGreaterThanOrEqual(45)

    // Open Diagnostics on mobile, verify zero horizontal overflow, >= 45px footer buttons,
    // and that tapping COPY REPORT shows feedback inside the 390x844 viewport without scrolling.
    await diagnosticsButton(page).tap()
    await expect(copyReportButton(page)).toBeEnabled()
    expect(await checkNoOverflow()).toEqual({ docOverflow: false, bootOverflow: false })

    const copyBox = await copyReportButton(page).boundingBox()
    const rerunBox = await rerunButton(page).boundingBox()
    const backBox = await backButton(page).boundingBox()
    expect(copyBox!.height).toBeGreaterThanOrEqual(45)
    expect(rerunBox!.height).toBeGreaterThanOrEqual(45)
    expect(backBox!.height).toBeGreaterThanOrEqual(45)

    await copyReportButton(page).tap()
    const diagStatus = page.locator('#bootloader .boot-status')
    await expect(diagStatus).toHaveText('Report copied')
    const statusBox = await diagStatus.boundingBox()
    expect(statusBox).not.toBeNull()
    expect(statusBox!.y).toBeGreaterThanOrEqual(0)
    expect(statusBox!.y + statusBox!.height).toBeLessThanOrEqual(844)

    // Return to root menu, inspect Reset workspace confirm on mobile: zero overflow & >= 45px buttons.
    await backButton(page).tap()
    await expect(resetTargetButton(page)).toBeVisible()
    await resetTargetButton(page).tap()
    await expect(cancelResetButton(page)).toBeVisible()
    await expect(confirmResetButton(page)).toBeVisible()
    expect(await checkNoOverflow()).toEqual({ docOverflow: false, bootOverflow: false })

    const cancelBox = await cancelResetButton(page).boundingBox()
    const confirmBox = await confirmResetButton(page).boundingBox()
    expect(cancelBox!.height).toBeGreaterThanOrEqual(45)
    expect(confirmBox!.height).toBeGreaterThanOrEqual(45)

    // Return to root menu via Cancel and boot Console via tap.
    await cancelResetButton(page).tap()
    await expect(consoleButton(page)).toBeVisible()
    await consoleButton(page).tap()
    await ready(page)
    await expect(page.locator('#bootloader')).toBeHidden()
    await expect(page.locator('main')).toHaveAttribute('data-shell', 'console')
  })
})
