import { expect, type Page } from '@playwright/test'
import { ShellMode } from '../../src/wm'
import { command, installBinary, submit } from './console'
import { FIRST_TERMINAL, loadDesktopModule, openDesktop, windowFrame } from './desktop'
import { holdAsset, waitForAsset } from './held-asset'
import { navigate } from './navigation'
import { BOOT_PACKAGE, openWithoutTerminal } from './early'
import { PHONE, keys } from './phone'
import { shellConsumer, structuralConsumer } from './prompt-consumer'
import { SLOW_TAPS } from './touch'
import { buildWaylandShmGuestWasm } from './wayland-client'
import { mirrorReady, open, ready, screen, test, WorkspaceProfile } from './workspace'

test.use(SLOW_TAPS)

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const item = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true })
const toolbar = (page: Page) => page.getByRole('toolbar', { name: 'Workspace' })
const detach = (page: Page) => button(page, 'Detach shell').click()

async function custom(page: Page) {
  await detach(page)
  await button(page, 'Custom shell').click()
  await ready(page)
}

test.describe('during cold boot', () => {
  test.use({ workspaceProfile: WorkspaceProfile.Cold })

  test('automatic first admission leaves typing in the mode editor until an explicit switch', async ({
    page,
  }) => {
    await shellConsumer(page)
    const boot = await holdAsset(page, BOOT_PACKAGE)
    const editor = page.getByLabel('Window note')
    try {
      await navigate(page, '/')
      await waitForAsset(page, boot)
      await detach(page)
      await button(page, 'Mixed shell').click()
      await editor.click()
      await page.keyboard.type('before ')
    } finally {
      boot.release()
    }
    await ready(page)
    await page.keyboard.type('echo after')
    await page.keyboard.press('Enter')
    await expect(editor).toBeFocused()
    await expect(editor).toHaveValue('before echo after')
    await page.keyboard.press('Alt+Shift+Enter')
    await expect(toolbar(page)).toContainText('Terminal 2')
    await command(page, 'echo switched', 'switched')
    await page.keyboard.press('Alt+Shift+H')
    await expect(toolbar(page)).toContainText('Terminal 1')
    await command(page, 'echo original', 'original')
    expect(await screen(page)).not.toContain('echo after')
  })

  test('structural shell CSS alone places and conceals the custom console panel', async ({
    page,
  }) => {
    await structuralConsumer(page)
    const boot = await holdAsset(page, BOOT_PACKAGE)
    const stage = page.locator('#desktop-stage')
    const panel = page.locator('#console')
    try {
      await navigate(page, '/')
      await waitForAsset(page, boot)
      await stage.evaluate((el) => {
        Object.assign(el.style, { position: 'relative', height: '600px' })
      })
      await expect(panel).toBeVisible()
      expect(await panel.boundingBox()).toEqual(await stage.boundingBox())
    } finally {
      boot.release()
    }
    await ready(page)
    await expect(panel).toHaveCSS('visibility', 'hidden')
    await button(page, 'Log').click()
    await expect(button(page, 'Hide log')).toBeVisible()
    expect(await panel.boundingBox()).toEqual({ ...(await stage.boundingBox()), height: 270 })
    await expect(panel).toHaveCSS('box-shadow', 'none')
    await button(page, 'Hide log').click()
    await expect(panel).toHaveCSS('visibility', 'hidden')
  })
})

test('mixed controls use the stock menu, restore focus and release retired buttons', async ({
  page,
}) => {
  await shellConsumer(page)
  const desktop = await openDesktop(page)
  await detach(page)
  await button(page, 'Mixed shell').click()
  const apps = button(page, 'Apps')
  const log = button(page, 'Log')
  const note = page.getByLabel('Window note')
  await note.click()
  await page.keyboard.type('draft')
  await expect(note).toHaveValue('draft')
  expect(await screen(page)).toMatch(/~ \$$/)
  await apps.locator('span').click()
  await expect(item(page, 'New terminal')).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(item(page, 'Console')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('menu')).toBeHidden()
  await expect(log).toHaveAttribute('aria-pressed', 'true')
  await button(page, 'Hide log').click()
  await expect(log).toHaveAttribute('aria-pressed', 'false')
  await command(page, 'echo returned', 'returned')
  await apps.click()
  const stale = await item(page, 'New terminal').elementHandle()
  const old = await log.elementHandle()
  const editor = page.getByLabel('Notebook')
  await editor.click()
  await expect(page.getByRole('menu')).toBeHidden()
  await custom(page)
  await stale!.evaluate((el: HTMLButtonElement) => el.click())
  await old!.evaluate((el: HTMLButtonElement) => el.click())
  await expect(editor).toBeFocused()
  await page.keyboard.type('outside')
  await expect(editor).toHaveValue('outside')
  expect(await desktop.evaluate((d) => d.desktopSnapshot())).toMatchObject({
    windowIds: [FIRST_TERMINAL],
    consoleOpen: false,
  })
})

test('Escape returns typing from a launcher search and leaves a surviving editor alone', async ({
  page,
}) => {
  await shellConsumer(page)
  await openDesktop(page)
  await custom(page)
  const apps = button(page, 'Apps')
  const search = page.getByLabel('Find an app')
  const note = page.getByLabel('Window note')
  await apps.click()
  await search.click()
  await page.keyboard.type('term')
  for (const [key, caret] of [
    ['ArrowLeft', 3],
    ['End', 4],
    ['Home', 0],
    ['ArrowRight', 1],
  ] as const) {
    await page.keyboard.press(key)
    await expect(search).toBeFocused()
    await expect(search).toHaveJSProperty('selectionStart', caret)
    await expect(search).toHaveJSProperty('selectionEnd', caret)
  }
  for (const key of ['ArrowUp', 'ArrowDown']) {
    await page.keyboard.press(key)
    await expect(search).toBeFocused()
  }
  await page.keyboard.press('Escape')
  await expect(search).toBeHidden()
  await submit(page, 'echo resumed')
  await expect.poll(() => screen(page)).toContain('~ $ echo resumed\nresumed\n~ $')
  await apps.click()
  await expect(search).toHaveValue('term')
  await note.focus()
  await page.keyboard.press('Escape')
  await expect(search).toBeHidden()
  await page.keyboard.type('still editing')
  await expect(note).toHaveValue('still editing')
  const lines = await screen(page)
  expect(lines.match(/^resumed$/gm)).toHaveLength(1)
  expect(lines).not.toContain('still editing')
})

test('custom controls keep the granted console without local launch authority', async ({
  page,
}) => {
  await open(page)
  const other = await page.context().newPage()
  await shellConsumer(other)
  await navigate(other, '/')
  await mirrorReady(other)
  await detach(other)
  await button(other, 'Custom shell').click()
  await expect(other.getByRole('status')).toHaveText(
    'Custom · Following another tab · Terminal ready',
  )
  await button(other, 'Apps').click()
  await expect(item(other, 'Open shell')).toBeDisabled()
  await expect(item(other, 'Add desktop')).toBeEnabled()
  await expect(item(other, 'Show log')).toBeEnabled()
  await other.keyboard.press('Escape')
  await expect(button(other, 'Start a shell')).toBeHidden()
  const log = button(other, 'Log')
  if ((await log.getAttribute('aria-pressed')) !== 'true') await log.click()
  await expect(other.locator('#console textarea')).toBeFocused()
  await command(other, 'echo from-copy', 'from-copy')
  await expect.poll(() => screen(page)).toContain('from-copy\n~ $')
})

test('custom menu navigates enabled refs, runs once and returns to the empty desktop', async ({
  page,
}) => {
  await shellConsumer(page)
  await openDesktop(page)
  await custom(page)
  const apps = button(page, 'Apps')
  const menu = page.getByRole('menu')
  await apps.click()
  await expect(item(page, 'Open shell')).toBeFocused()
  await page.keyboard.press('End')
  await expect(item(page, 'Show log')).toBeFocused()
  await page.keyboard.press('Home')
  await expect(item(page, 'Open shell')).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(item(page, 'Show log')).toBeFocused()
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowDown')
  await expect(item(page, 'Use tiles')).toBeFocused()
  await page.keyboard.press('Space')
  await expect(menu).toBeHidden()
  await apps.click()
  await expect(item(page, 'Use tiles')).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Enter')
  await expect(menu).toBeHidden()
  await expect(toolbar(page)).toContainText('Terminal 2')
  await expect(page.locator('strong[data-client]')).toHaveCount(2)
  await submit(page, 'exit')
  await expect(toolbar(page)).toContainText('Terminal 1')
  await submit(page, 'exit')
  await button(page, 'Start a shell').click()
  await ready(page)
  await expect(page.locator('strong[data-client]')).toHaveCount(1)
  await command(page, 'echo fresh', 'fresh')
})

test('failed and reentrant panel setup release controls and leave the terminal running', async ({
  page,
}) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await shellConsumer(page)
  await openDesktop(page)
  await command(page, 'held=$$')
  await detach(page)
  for (const action of ['Fail panel', 'Retire panel']) {
    await button(page, action).click()
    const message = action === 'Fail panel' ? 'Failed panel' : 'AbortError'
    await expect(page.getByLabel('Host outcome')).toContainText(message)
    await expect(page.getByLabel('Host outcome')).toContainText('disposed 1')
    await expect(toolbar(page)).toHaveCount(0)
    await expect(page.getByRole('menu', { includeHidden: true })).toHaveCount(0)
    await expect(keys(page).getByRole('button')).toHaveCount(0)
  }
  await button(page, 'Stock shell').click()
  const target = await page.evaluateHandle(() => document.activeElement)
  await page
    .getByRole('toolbar')
    .getByText('Terminal 1', { exact: true })
    .filter({ visible: true })
    .click()
  expect(await target.evaluate((el) => el === document.activeElement)).toBe(true)
  await command(page, '[ "$held" = "$$" ] && echo alive', 'alive')
  expect(errors).toEqual([])
})

test('late failure during console creation preserves accepted typing for the first terminal', async ({
  page,
}) => {
  await shellConsumer(page)
  const held = await openWithoutTerminal(page)
  try {
    await page.keyboard.type('echo once')
    await page.keyboard.press('Enter')
    await detach(page)
    await button(page, 'Fail panel').click()
  } finally {
    held.release()
  }
  await expect.poll(() => screen(page), { timeout: 60_000 }).toContain('echo once\nonce\n~ $')
  const outcome = page.getByLabel('Host outcome')
  await expect(outcome).toHaveText('Panel failure 1')
  await ready(page)
  await expect(toolbar(page)).toContainText('Terminal 1')
  expect((await screen(page)).match(/^once$/gm)).toHaveLength(1)
  await command(page, 'echo restored', 'restored')
  await expect(outcome).toHaveText('Panel failure 1')
})

test.describe('during cold Console boot', () => {
  test.use({ workspaceProfile: WorkspaceProfile.Cold })

  test('boot leaves the Console editor in charge of typing', async ({ page }) => {
    await shellConsumer(page, ShellMode.Console)
    const boot = await holdAsset(page, BOOT_PACKAGE)
    const note = page.getByLabel('Console note')
    try {
      await navigate(page, '/?shell=console')
      await waitForAsset(page, boot)
      await detach(page)
      await button(page, 'Custom shell').click()
      await note.focus()
      await page.keyboard.type('kept')
    } finally {
      boot.release()
    }
    await ready(page)
    await page.keyboard.type(' here')
    await expect(note).toHaveValue('kept here')
    await button(page, 'Type here').click()
    await command(page, 'echo back', 'back')
    expect(await screen(page)).not.toContain('kept here')
  })
})

test('a Console step takes typing from an editor while automatic fallback preserves it', async ({
  page,
}) => {
  await shellConsumer(page, ShellMode.Console)
  await open(page)
  await installBinary(page, '/home/user/gui', await buildWaylandShmGuestWasm())
  await submit(page, './gui &')
  const guest = page.locator('.wayland-window')
  await expect(guest).toBeVisible()
  await custom(page)
  const note = page.getByLabel('Console note')
  await note.focus()
  await page.keyboard.type('keep')
  await page.keyboard.press('Alt+Shift+H')
  await expect(guest).toBeHidden()
  await submit(page, 'echo selected')
  await expect(note).toHaveValue('keep')
  await expect.poll(() => screen(page)).toContain('~ $ echo selected\nselected\n~ $')

  await page.keyboard.press('Alt+Shift+L')
  await expect(guest).toBeVisible()
  await note.focus()
  await page.keyboard.press('Alt+Shift+Q')
  await expect(guest).toHaveCount(0)
  await page.keyboard.type(' editing')
  await expect(note).toHaveValue('keep editing')
  const lines = await screen(page)
  expect(lines.match(/^selected$/gm)).toHaveLength(1)
  expect(lines).not.toContain(' editing')
})

test('Console parts follow kiosk focus, retain Bash and show EOF after a swap', async ({
  page,
}) => {
  await shellConsumer(page, ShellMode.Console)
  await open(page)
  await installBinary(page, '/home/user/gui', await buildWaylandShmGuestWasm())
  await command(page, 'owner=$$')
  const desktop = await loadDesktopModule(page)
  await submit(page, './gui')
  await expect.poll(() => desktop.evaluate((d) => d.desktopSnapshot().consoleInFront)).toBe(false)
  await detach(page)
  await button(page, 'Custom shell').click()
  const type = button(page, 'Type here')
  await expect(type).toBeDisabled()
  await page.keyboard.press('Alt+Shift+H')
  await expect(type).toBeEnabled()
  await page.keyboard.press('Alt+Shift+L')
  await expect(type).toBeDisabled()
  await page.keyboard.press('Alt+Shift+Q')
  await expect(type).toBeEnabled()
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
  await type.focus()
  await page.keyboard.press('Space')
  await command(page, '[ "$owner" = "$$" ] && echo same', 'same')
  await submit(page, 'exit')
  await expect(page.getByLabel('Console state')).toContainText('halted')
  await expect(page.getByRole('alertdialog')).toBeVisible()
})

test.describe('phone controls', () => {
  test.use(PHONE)
  test('custom touches change look, type in the panel and dismiss one layer at a time', async ({
    page,
  }) => {
    await shellConsumer(page)
    await openDesktop(page)
    await custom(page)
    const apps = button(page, 'Apps')
    const log = button(page, 'Log')
    await apps.tap()
    await item(page, 'Spread cards').tap()
    await apps.tap()
    await expect(item(page, 'Spread cards')).toHaveAttribute('aria-pressed', 'true')
    await apps.tap()
    await expect(page.getByRole('menu')).toBeHidden()
    await button(page, 'Windows').tap()
    await expect(keys(page)).toBeHidden()
    await log.tap()
    await expect(log).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(() => screen(page)).toMatch(/~ \$$/)
    await button(page, 'Ctrl-C').tap()
    await expect.poll(() => screen(page)).toMatch(/\^C\s+.*~ \$$/)
    await expect(log).toHaveAttribute('aria-pressed', 'true')
    await log.tap()
    await expect(keys(page)).toBeHidden()
    await page.keyboard.press('Escape')
    await expect(keys(page)).toBeVisible()
    await detach(page)
    await button(page, 'Stock shell').click()
    await button(page, 'Waffle OS').tap()
    await expect(page.getByRole('menuitemradio', { name: 'Side by side' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
  })
})

test('custom desktop controls move the same shell and a retired choice cannot move it again', async ({
  page,
}) => {
  // Retire the route with the entry request. Chromium can stall unroute once workers start.
  await shellConsumer(page, ShellMode.Desktop, 1)
  await openDesktop(page)
  await custom(page)
  await command(page, 'saved=$$')
  await button(page, 'Apps').click()
  const popup = page.waitForEvent('popup')
  await item(page, 'Add desktop').click()
  const other = await popup
  try {
    const send = button(page, 'Send to Desktop 2')
    await expect(send).toBeVisible()
    const old = await send.elementHandle()
    await send.click()
    expect(
      await toolbar(page).locator('[data-transfer-updates]').getAttribute('data-transfer-updates'),
    ).toBe('1')
    const back = button(other, 'Send to Main desktop')
    await expect(back).toBeVisible()
    await other.bringToFront()
    await submit(other, 'echo moved-$saved-$$')
    await expect.poll(() => screen(page)).toMatch(/moved-(\d+)-\1\n~ \$$/)
    await back.click()
    expect(
      await toolbar(other).locator('[data-transfer-updates]').getAttribute('data-transfer-updates'),
    ).toBe('1')
    await expect(send).toBeVisible()
    await old!.evaluate((node) => (node as HTMLButtonElement).click())
    await page.bringToFront()
    await submit(page, 'echo returned-$saved-$$')
    await expect.poll(() => screen(page)).toMatch(/returned-(\d+)-\1\n~ \$$/)
    await expect(send).toBeVisible()
    await expect(back).toHaveCount(0)
  } finally {
    await other.close()
  }
  await expect(button(page, 'Send to Desktop 2')).toHaveCount(0)
})

async function openExtraDesktop(page: Page) {
  await shellConsumer(page, ShellMode.Desktop, 1)
  await openDesktop(page)
  await custom(page)
  await button(page, 'Apps').click()
  const popup = page.waitForEvent('popup')
  await item(page, 'Add desktop').click()
  const child = await popup
  await expect(button(page, 'Send to Desktop 2')).toBeVisible()
  return child
}

test('a secondary note keeps typing through terminal fallback', async ({ page }) => {
  const child = await openExtraDesktop(page)
  try {
    await child.bringToFront()
    await button(child, 'Start a shell').click()
    await expect(toolbar(child)).toContainText('Terminal 2')
    await submit(child, 'owner=$$')
    await expect.poll(() => screen(page)).toContain('~ $ owner=$$\n~ $')
    await child.keyboard.press('Alt+Shift+Enter')
    await expect(toolbar(child)).toContainText('Terminal 3')
    const note = child.getByLabel('Window note')
    await note.fill('first ')
    await child.keyboard.press('Alt+Shift+Q')
    await expect(toolbar(child)).toContainText('Terminal 2')
    await child.keyboard.type('second')
    await expect(note).toHaveValue('first second')
    await expect(note).toBeFocused()
    expect(await screen(page)).not.toContain('second')
    await child.keyboard.press('Alt+Shift+Enter')
    await expect(child.locator('strong[data-client="terminal-4"]')).toBeVisible()
    await submit(child, 'echo fresh-$owner')
    await expect.poll(() => screen(page)).toContain('~ $ echo fresh-$owner\nfresh-\n~ $')
  } finally {
    await child.close()
  }
})

test('a note retained in Main cannot veto a secondary shell request', async ({ page }) => {
  const child = await openExtraDesktop(page)
  try {
    const note = page.getByLabel('Window note')
    await page.bringToFront()
    await note.fill('retain')
    await child.bringToFront()
    await button(child, 'Start a shell').click()
    await expect(button(child, 'Send to Main desktop')).toBeVisible()
    await submit(child, 'echo direct')
    await expect.poll(() => screen(page)).toContain('~ $ echo direct\ndirect\n~ $')
    await expect(toolbar(child)).toContainText('Terminal 2')
    await expect(note).toHaveValue('retain')
  } finally {
    await child.close()
  }
})

test.describe('desktop to phone', () => {
  test.use({ hasTouch: true })
  test('closing secondary outputs removes stale destinations from custom controls', async ({
    page,
  }) => {
    const child = await openExtraDesktop(page)
    const closed = child.waitForEvent('close')
    await page.setViewportSize(PHONE.viewport)
    await closed
    await expect(button(page, 'Windows')).toBeVisible()
    await expect(button(page, 'Send to Desktop 2')).toHaveCount(0)
  })
  test('the stock launcher only offers Open desktop on a wide desktop', async ({ page }) => {
    await openDesktop(page)
    await button(page, 'Waffle OS').click()
    const action = item(page, 'Open desktop')
    await expect(action).toBeVisible()
    await expect(action).toBeEnabled()
    await page.keyboard.press('Escape')
    await page.setViewportSize(PHONE.viewport)
    await button(page, 'Waffle OS').tap()
    await expect(page.getByRole('menuitemradio', { name: 'Side by side' })).toBeVisible()
    await expect(action).toBeHidden()
  })
})

for (const mode of [ShellMode.Desktop, ShellMode.Console]) {
  test(`explicit selection takes typing from an editor on a ${mode} follower`, async ({ page }) => {
    await openDesktop(page)
    await command(page, 'mark=window')
    const other = await page.context().newPage()
    const kiosk = mode === ShellMode.Console
    await shellConsumer(other, mode)
    await navigate(other, '/')
    await mirrorReady(other)
    const frame = windowFrame(other, FIRST_TERMINAL)
    await expect(frame.locator('.wos-terminal-mount')).toHaveJSProperty('inert', false)
    await detach(other)
    await button(other, kiosk ? 'Custom shell' : 'Mixed shell').click()
    const editor = other.getByLabel(kiosk ? 'Console note' : 'Window note')
    await editor.focus()
    await other.keyboard.type('kept')
    await expect(editor).toHaveValue('kept')
    if (kiosk) await other.keyboard.press('Alt+Shift+L')
    else await frame.locator('.wos-win-title').click()
    await expect(frame.locator('textarea')).toBeFocused()
    await command(other, 'echo selected-$mark', 'selected-window')
    await expect(editor).toHaveValue('kept')
    if (!kiosk) return
    await editor.focus()
    await other.keyboard.press('Alt+Shift+H')
    await expect(other.locator('#console textarea')).toBeFocused()
    await command(other, 'echo console-${mark:-primary}', 'console-primary')
    await expect(editor).toHaveValue('kept')
  })
}
