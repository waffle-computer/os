import { expect, type Page } from '@playwright/test'
import { PageLoad } from '../../scripts/update-contract'
import { BootKey, BootState } from '../../src/bootloader/contract'
import { ShellReadiness } from '../../src/session/shell-startup'
import { ShellMode } from '../../src/shell-mode'
import { SHELL_STORAGE_KEY } from '../../src/ui/shell/mode'
import { entry, watchWallpapers } from './boot-assets'
import { command, installBinary, shellPid } from './console'
import {
  expectBlankConsole,
  expectFrozenConsoleMenu,
  expectQuietConsole,
  watchConsoleHandoff,
} from './console-handoff'
import { watchResources } from './console-resources'
import { TERMINAL_WASM } from './early'
import { startFirstFilesSite } from './first-files-site'
import { holdAsset } from './held-asset'
import { navigate } from './navigation'
import { buildWaylandShmGuestWasm } from './wayland-client'
import {
  closeSession,
  current,
  isWarmContext,
  ready,
  screen,
  shellUrl,
  test,
  WorkspaceProfile,
} from './workspace'

test.describe.configure({ timeout: 180_000 })

const menu = '/?boot=menu'
const desktopButton = (page: Page) => page.getByRole('button', { name: /Boot Desktop \(GUI\)/ })
const consoleButton = (page: Page) =>
  page.getByRole('button', { name: /Boot Console \(\/dev\/console\)/ })
// The boot console is also /dev/pts/0. A window gets a different slave.
const CONSOLE_DEVICE = 0x8800
// The SHM guest exits here only if socket() succeeded and connect() failed.
const CONNECT_FAILED = 2

async function expectLogin(page: Page) {
  await ready(page)
  await expect(page.locator('main')).toHaveAttribute('data-shell', ShellMode.Console)
  await expect(
    page.locator('#desktop-stage > #console:only-child #terminal .ghostty-webgpu'),
  ).toBeVisible()
  expect(await screen(page)).toContain('waffle init: kernel')
  const pid = await shellPid(page)
  const session = await current(page)
  const login = await session.evaluate(async (s, pid) => {
    const fs = s.runtime.filesystem
    return {
      ready: await s.console.ready,
      window: Boolean(s.firstShell),
      init: await fs.readText('/proc/1/cmdline'),
      shell: await fs.readText(`/proc/${pid}/stat`),
    }
  }, pid)
  expect(login.ready).toBe(ShellReadiness.Ready)
  expect(login.window).toBe(false)
  expect(login.init?.split('\0')[0]).toBe('/sbin/init')
  const [id, name, , parent, group, leader, tty, foreground] = login.shell?.split(' ') ?? []
  expect({ id, name, parent, group, leader, tty, foreground }).toEqual({
    id: pid,
    name: '(bash)',
    parent: '1',
    group: pid,
    leader: pid,
    tty: String(CONSOLE_DEVICE),
    foreground: pid,
  })
  await command(page, 'shopt -q login_shell && echo console-$$ >/dev/console', 'console-' + pid)
  await command(page, '[[ ! -v WAYLAND_DISPLAY && ! -v XDG_RUNTIME_DIR ]] && echo unset', 'unset')
}

async function exerciseConsole(
  page: Page,
  watched: Awaited<ReturnType<typeof watchResources>>,
  client?: (page: Page) => Promise<void>,
) {
  await expectLogin(page)
  await client?.(page)
  await command(page, 'status | grep OPFS', '/home/user on OPFS')
  await closeSession(page)
  await watched.expectTextOnly()
}

async function expectNoDisplay(page: Page) {
  await installBinary(page, '/home/user/wl-shm', await buildWaylandShmGuestWasm())
  await command(page, './wl-shm; echo connect=$?', 'connect=' + CONNECT_FAILED)
}

/** Type one command across the handoff from the early field to the actual Ghostty canvas. */
async function bootFromKeyboard(page: Page) {
  const expectClean = await watchConsoleHandoff(page)
  const target = await holdAsset(page, '**' + entry(PageLoad.Console))
  const terminal = await holdAsset(page, TERMINAL_WASM)
  const session = await holdAsset(page, '**' + entry(PageLoad.Session))
  try {
    await page.keyboard.press(BootKey.ArrowDown)
    await expect(consoleButton(page)).toBeFocused()
    await page.keyboard.press(BootKey.Enter)
    await target.requested
    await expectFrozenConsoleMenu(page)
    target.release()
    await Promise.all([terminal.requested, session.requested])
    await expectQuietConsole(page, 'Opening terminal…')
    await page.keyboard.type('echo console-')
    terminal.release()
    await expectQuietConsole(page, 'Booting')
    await expect(page.locator('#terminal .ghostty-webgpu')).toBeVisible()
    // Check the real renderer before decoding the screenshot creates another 2D context.
    expect(await page.evaluate(() => window.consoleObservations.graphics)).toContain('2d')
    await page.keyboard.type('handoff')
    await page.keyboard.press(BootKey.Enter)
    await expectBlankConsole(page)
  } finally {
    target.release()
    terminal.release()
    session.release()
  }
  await ready(page)
  await expect.poll(() => screen(page)).toContain('\nconsole-handoff\n')
  expect((await screen(page)).match(/^console-handoff$/gm)).toHaveLength(1)
  await expectClean()
}

test('a saved Console boots from the warm disk without loading window files', async ({ page }) => {
  expect(isWarmContext(page.context())).toBe(true)
  const watched = await watchResources(page)
  await navigate(page, '/')
  expect(await page.evaluate((key) => localStorage.getItem(key), SHELL_STORAGE_KEY)).toBe(
    ShellMode.Console,
  )
  await exerciseConsole(page, watched)
})

test.describe('cold disk', () => {
  test.use({ workspaceProfile: WorkspaceProfile.Cold })

  test('direct Console runs login Bash on /dev/console and a Wayland client finds no display', async ({
    page,
  }) => {
    const watched = await watchResources(page)
    await navigate(page, shellUrl('/', ShellMode.Console))
    await exerciseConsole(page, watched, expectNoDisplay)
  })

  test('the menu boots Console without a first-file list', async ({ page, baseURL }) => {
    await using site = await startFirstFilesSite(baseURL!, { names: false })
    const watched = await watchResources(page, site.downloads)
    const wallpapers = watchWallpapers(page)
    await navigate(page, site.origin + menu)
    await expect(consoleButton(page)).toBeVisible()
    await watched.expectFirmwareOnly()
    await bootFromKeyboard(page)
    await exerciseConsole(page, watched)
    expect(wallpapers).toEqual([])
  })

  test('F2 changes Desktop POST to Console before any window files are requested', async ({
    page,
  }) => {
    const watched = await watchResources(page)
    const shared = await holdAsset(page, '**' + entry(PageLoad.Page))
    try {
      await navigate(page, shellUrl('/', ShellMode.Desktop), { waitUntil: 'commit' })
      await shared.requested
      await expect(desktopButton(page)).toHaveAttribute('data-selected', 'true')
      await expect(page.locator('#bootloader')).toHaveAttribute('data-boot-state', BootState.Post)
      await page.keyboard.press(BootKey.Interrupt)
      await expect(desktopButton(page)).toBeFocused()
    } finally {
      shared.release()
    }
    await consoleButton(page).click()
    await exerciseConsole(page, watched)
  })

  test('choosing Desktop records both Desktop entries even when the presentation request fails', async ({
    page,
  }) => {
    const watched = await watchResources(page)
    const presentation = entry(PageLoad.Presentation)
    await page.route('**' + presentation, (route) => route.abort())
    await navigate(page, menu)
    await expect(desktopButton(page)).toBeVisible()
    await watched.expectFirmwareOnly()
    await Promise.all([
      page.waitForEvent('requestfailed', (r) => new URL(r.url()).pathname === presentation),
      desktopButton(page).click(),
    ])
    await expect
      .poll(watched.desktopFiles)
      .toEqual(expect.arrayContaining([entry(PageLoad.Desktop), presentation]))
  })
})
