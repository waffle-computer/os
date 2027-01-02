import { expect, type Locator, type Page } from '@playwright/test'
import { InterfaceName, XdgToplevelRequest } from '../../src/compositor'
import { ShellMode } from '../../src/shell-mode'
import { LayoutMode } from '../../src/wm'
import { encodeWaylandReq } from '../wayland-helpers'
import { command, installBinary, runShellCapture, shellPid, submit } from './console'
import { FIRST_TERMINAL, openDesktop, windowFrame } from './desktop'
import { queueTerminals } from './early'
import { centre, glass, handle, PHONE } from './phone'
import { assembleShmGuest } from './wayland-client'
import { waylandWindow } from './wayland-window'
import { current, halted, ready, screen, test, WorkspaceProfile } from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold, viewport: { width: 1360, height: 900 } })
test.describe.configure({ timeout: 180_000 })

function task(page: Page, name: string) {
  return page
    .getByRole('navigation', { name: 'Taskbar' })
    .getByRole('button', { name, exact: true })
}

async function expectTerminalFit(frame: Locator) {
  // The body excludes the frame strokes. Ghostty reserves its own scrollbar and fits whole cells.
  const { available, surface } = await frame.locator('.wos-win-body').evaluate((body) => {
    const terminal = body.querySelector('.ghostty-webgpu')!
    return {
      available: [body.clientWidth, body.clientHeight],
      surface: [terminal.clientWidth, terminal.clientHeight],
    }
  })
  expect(surface).toEqual(available)
}

function dimensions(frame: Locator) {
  return frame.evaluate((el) => {
    const surface = el.querySelector('.wayland-canvas, .ghostty-webgpu')!
    return [el.clientWidth, el.clientHeight, surface.clientWidth, surface.clientHeight]
  })
}

async function expectConcealed(frame: Locator, size: readonly number[]) {
  await expect(frame).toHaveAttribute('hidden', '')
  await expect(frame).toHaveCSS('visibility', 'hidden')
  expect(size.every((n) => n > 0)).toBe(true)
  expect(await dimensions(frame)).toEqual(size)
  const reachable = await frame.evaluate((el) => {
    const { x, y, width, height } = el.getBoundingClientRect()
    const hits = document.elementsFromPoint(x + width / 2, y + height / 2)
    el.querySelector<HTMLElement>('.wayland-surface-host, .ghostty-webgpu-input')!.focus()
    return hits.some((hit) => el.contains(hit)) || el.contains(document.activeElement)
  })
  expect(reachable).toBe(false)
}

async function boot(page: Page) {
  const desktop = await openDesktop(page)
  await expect(page.locator('main')).toHaveAttribute('data-shell', ShellMode.Desktop)
  await expect(page.locator('#console')).toBeHidden()
  expect(await desktop.evaluate((d) => d.desktopSnapshot())).toMatchObject({
    layout: LayoutMode.Floating,
    focusedId: FIRST_TERMINAL,
    windowIds: [FIRST_TERMINAL],
  })
  await expect(page.locator('main.waffle-desktop > #desktop-stage > .wos-wm')).toHaveCount(1)
  await expect(
    page.locator('.wos-top-bar, .wos-launcher, .fixture-terminal, .fixture-editor'),
  ).toHaveCount(0)
  await expect(task(page, 'Terminal')).toHaveAttribute('aria-current', 'true')
  await expect(task(page, 'Editor')).toHaveCount(0)
  return desktop
}

async function installedShell(page: Page) {
  const owner = await current(page)
  const program = await owner.evaluate((session) =>
    session.listPrograms().find((entry) => entry.aliases.includes('/bin/sh')),
  )
  expect(program?.state.kind).toBe('installed')
  return program!
}

test('a Wayland task restores its own window across desktops and closes through the guest', async ({
  page,
}) => {
  await boot(page)
  const pid = await shellPid(page)
  const title = 'Terminal'
  const app = encodeWaylandReq(12, InterfaceName.XdgToplevel, XdgToplevelRequest.SetAppId, [title])
  const guest = await assembleShmGuest({ title, steps: [{ requests: [app] }] })
  await installBinary(page, '/home/user/wl-task', guest)
  await submit(page, './wl-task')
  const win = waylandWindow(page, title)
  await expect(win).toHaveAttribute('data-app-id', title)
  await expect(win.locator('.wayland-canvas')).toBeVisible()
  const guestSize = await dimensions(win)
  const button = task(page, 'Wayland · Terminal')
  const terminal = task(page, 'Terminal')
  await expect(button).toHaveAttribute('data-running', 'true')
  await expect(button).toHaveAttribute('aria-current', 'true')
  await expect(terminal).not.toHaveAttribute('aria-current', 'true')
  const icon = button.locator('img')
  await expect(icon).toBeVisible()
  expect(await icon.getAttribute('src')).not.toBe(await terminal.locator('img').getAttribute('src'))
  await button.hover()
  const tooltip = page.getByRole('tooltip')
  await expect(tooltip).toContainText('Wayland · Terminal')
  await expect(tooltip).toContainText('Desktop 1')
  await button.click()
  await expectConcealed(win, guestSize)
  await expect(terminal).toHaveAttribute('aria-current', 'true')
  const shell = windowFrame(page, FIRST_TERMINAL)
  const shellSize = await dimensions(shell)
  await page.getByRole('button', { name: 'Desktop 2', exact: true }).click()
  await expectConcealed(shell, shellSize)
  await expect(button).toHaveAttribute('data-running', 'true')
  await button.click()
  await expect(win).toBeVisible()
  await expect(button).toHaveAttribute('aria-current', 'true')
  await expect(page.getByRole('button', { name: 'Desktop 1', exact: true })).toHaveAttribute(
    'aria-current',
    'true',
  )
  await terminal.click()
  await expect(terminal).toHaveAttribute('aria-current', 'true')
  await button.click({ button: 'right' })
  const menu = page.getByRole('menu', { name: 'Wayland · Terminal' })
  await expect(menu.getByRole('menuitem')).toHaveCount(2)
  await menu.getByRole('menuitem', { name: 'Close window' }).click()
  await expect(win).toHaveCount(0)
  await expect(button).toHaveCount(0)
  expect(await shellPid(page)).toBe(pid)
})

test.describe('phone', () => {
  test.use(PHONE)

  test('without a clipboard, tapping a program or pressing Enter selects its installed path', async ({
    page,
  }) => {
    await page.addInitScript(() =>
      Object.defineProperty(navigator, 'clipboard', { value: undefined }),
    )
    const desktop = await boot(page)
    const { name, path } = await installedShell(page)
    const before = await screen(page)
    await task(page, 'Command bar').tap()
    const search = page.getByRole('combobox', { name: 'Search commands' })
    const show = page.getByRole('option', { name: 'Show executable path for ' + name, exact: true })
    await expect(show).toHaveCount(0)
    for (const term of [name, path, '/bin/sh']) {
      await search.fill(term)
      await expect(show).toHaveCount(1)
      await expect(show).toContainText(path)
      await expect(show).toContainText('Show executable path')
      await expect(page.getByRole('option', { name: /^Copy executable path/ })).toHaveCount(0)
    }
    const expectPath = async () => {
      await expect(search).toBeFocused()
      await expect(search).toHaveValue(path)
      await expect(search).toHaveJSProperty('selectionStart', 0)
      await expect(search).toHaveJSProperty('selectionEnd', path.length)
    }
    await show.tap()
    await expectPath()
    await search.fill(name)
    await expect(show).toHaveAttribute('aria-selected', 'true')
    await search.press('Enter')
    await expectPath()
    await search.press('Escape')
    await expect(search).toBeHidden()
    expect(await screen(page)).toBe(before)
    expect(await desktop.evaluate((d) => d.desktopSnapshot().windowIds)).toEqual([FIRST_TERMINAL])
  })

  test('the home handle takes a swipe and the picker keeps terminal grids fitted', async ({
    page,
  }) => {
    await boot(page)
    const first = windowFrame(page, FIRST_TERMINAL)
    await expect(first.locator('.wos-win-bar')).toHaveCSS('display', 'none')
    const size = await dimensions(first)
    await task(page, 'Terminal').click({ modifiers: ['Shift'] })
    await expectConcealed(first, size)
    await ready(page)
    const strip = handle(page)
    await expect(strip).toBeVisible()
    const from = await centre(strip)
    const hit = await strip.evaluate((el, { x, y }) => document.elementFromPoint(x, y) === el, from)
    expect(hit).toBe(true)
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(from.x, from.y / 2, { steps: 8 })
    await page.mouse.up()
    await expect(glass(page)).toBeVisible()
    await expect(first).toHaveJSProperty('inert', true)
    await expect(first).toBeVisible()
    await expectTerminalFit(first)
  })
})

test('typing goes straight to the selected shell after leaving full screen', async ({ page }) => {
  await boot(page)
  await page.keyboard.press('Alt+Shift+KeyF')
  await page.getByRole('button', { name: 'Exit full screen' }).click()
  await page.keyboard.type('echo restored')
  await expect.poll(() => screen(page)).toMatch(/echo restored$/)
  await page.keyboard.press('Enter')
  await expect.poll(() => screen(page)).toContain('\nrestored\n')
  const shortcut = await task(page, 'Command bar').getAttribute('aria-keyshortcuts')
  const chord = shortcut === 'Meta+P' ? 'Meta+p' : 'Alt+Shift+k'
  await page.keyboard.press(chord)
  const search = page.getByRole('combobox', { name: 'Search commands' })
  await expect(search).toBeFocused()
  await page.keyboard.press(chord)
  await expect(search).toHaveCount(0)
  await page.keyboard.press('Control+p')
  await expect.poll(() => screen(page)).toMatch(/echo restored$/)
})

test('a new terminal is blank until the guest supplies bytes and lock preserves the shell', async ({
  page,
}) => {
  const desktop = await boot(page)
  await expectTerminalFit(windowFrame(page, FIRST_TERMINAL))
  const first = await shellPid(page)
  const requests = await queueTerminals(page)
  await task(page, 'Terminal').click({ modifiers: ['Shift'] })
  await expect.poll(requests.asked).toBe(1)
  const second = windowFrame(page, 'terminal-2')
  await expect(second).toBeVisible()
  await expect(page.getByRole('status')).toContainText('Starting shell')
  expect(await screen(page)).toBe('')
  await requests.open(0)
  await ready(page)
  await expectTerminalFit(second)
  const pid = await shellPid(page)
  expect(pid).not.toBe(first)

  await page.getByRole('button', { name: 'Waffle OS menu' }).click()
  await page.getByRole('menuitem', { name: 'Lock screen', exact: true }).click()
  const locked = page.getByRole('dialog', { name: 'Locked' })
  await expect(locked).toBeVisible()
  await page.keyboard.press('Alt+Shift+Enter')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Alt+Shift+Space')
  await locked.locator('.lock-clock').click()
  await locked.getByRole('button', { name: 'Unlock' }).click()
  await expect(locked).toBeHidden()
  expect(await requests.asked()).toBe(1)
  expect(await desktop.evaluate((d) => d.desktopSnapshot().layout)).toBe(LayoutMode.Floating)
  expect(await shellPid(page)).toBe(pid)
  await second.getByRole('button', { name: 'Close window' }).click()
  await expect(second).toHaveCount(0)
  expect(await shellPid(page)).toBe(first)
})

test('Files and command search read the same guest home across a save and reload', async ({
  page,
}) => {
  await boot(page)
  const pid = await shellPid(page)
  const name = 'bash-' + crypto.randomUUID() + '.txt'
  const value = crypto.randomUUID()
  const result = await runShellCapture(page, 'printf %s ' + value + ' > ' + name)
  expect(result.code).toBe(0)
  await task(page, 'Files').click()
  const files = page.locator('.wos-app-window[data-app-id="Files"]')
  await expect(files).toHaveClass(/is-focused/)
  await files.getByRole('button', { name, exact: true }).click()
  await expect(files.locator('.wf-preview pre')).toHaveText(value)
  await files.getByRole('button', { name: 'Close window' }).click()
  await expect(files).toHaveCount(0)
  expect(await shellPid(page)).toBe(pid)
  await command(page, 'save', 'Synced /home/user to OPFS')
  await page.reload()
  await ready(page)
  expect(await runShellCapture(page, 'cat ' + name)).toMatchObject({ code: 0, stdout: value })
  await task(page, 'Command bar').click()
  await expect(page.getByRole('option', { name: 'Editor', exact: true })).toHaveCount(0)
  const search = page.getByRole('combobox', { name: 'Search commands' })
  await search.fill(name)
  const original = page.getByRole('option', { name, exact: true })
  await expect(original).toBeVisible()
  const owner = await current(page)
  const renamed = 'renamed-' + name
  await owner.evaluate(
    async ({ runtime }, { name, renamed }) => {
      const home = await runtime.filesystem.root('/home/user')
      try {
        await home.rename(name, renamed)
      } finally {
        await home.close()
      }
    },
    { name, renamed },
  )
  await expect(page.getByRole('option', { name: renamed, exact: true })).toBeVisible()
  await expect(original).toHaveCount(0)
  await expect(search).toBeFocused()
  await expect(search).toHaveValue(name)
  await search.press('Enter')
  await expect(files.locator('.wf-preview pre')).toHaveText(value)
  await task(page, 'Settings').click()
  await expect(page.locator('.wos-app-window[data-app-id="Settings"]')).toHaveClass(/is-focused/)
  await page.getByRole('button', { name: 'Waffle OS menu' }).click()
  await page.getByRole('menuitem', { name: 'Power off', exact: true }).click()
  await halted(page)
  await expect(page.locator('.desktop-strip, .desktop-layer, .wos-win')).toHaveCount(0)
  await expect(page.locator('#console')).toBeVisible()
})

test('a program name, path and alias offer one explicit copy action without sending terminal input', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const writes: string[] = []
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        async writeText(text: string) {
          if (writes.length) throw new DOMException('Denied', 'NotAllowedError')
          writes.push(text)
        },
        async readText() {
          return writes.join('\n')
        },
      },
    })
  })
  const desktop = await boot(page)
  const { name, path } = await installedShell(page)
  const before = await screen(page)
  await task(page, 'Command bar').click()
  const search = page.getByRole('combobox', { name: 'Search commands' })
  await expect(page.getByRole('option', { name: /^Copy executable path/ })).toHaveCount(0)
  const copy = page.getByRole('option', { name: 'Copy executable path for ' + name, exact: true })
  for (const term of [name, path, '/bin/sh']) {
    await search.fill(term)
    await expect(copy).toHaveCount(1)
    await expect(copy).toContainText(path)
    await expect(copy).toContainText('Copy executable path')
  }
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText())
  expect(await clipboard()).toBe('')
  await copy.click()
  await expect.poll(clipboard).toBe(path)
  await expect(search).toBeHidden()
  await expect(page.locator('.desktop-notice')).toHaveText('Copied ' + path)
  await task(page, 'Command bar').click()
  await search.fill('/bin/sh')
  await copy.click()
  await expect(page.locator('.desktop-notice')).toHaveText('Could not copy the executable path.')
  expect(await clipboard()).toBe(path)
  expect(await screen(page)).toBe(before)
  expect(await desktop.evaluate((d) => d.desktopSnapshot().windowIds)).toEqual([FIRST_TERMINAL])
})
