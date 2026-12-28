import { expect, test, type Page } from '@playwright/test'
import { LayoutConst } from '../../src/wm'
import { typeLikeAMac } from '../mac-keyboard'

const strip = (page: Page) => page.locator('.wos-wm-scrolling')
const focused = (page: Page) => page.locator('.wos-win.is-focused')
const offset = (page: Page) => strip(page).evaluate((el) => el.scrollLeft)

async function openStrip(page: Page) {
  await typeLikeAMac(page.context())
  await page.goto('/')
  await expect(page.getByRole('textbox', { name: 'Terminal input' })).toBeVisible()
  const bar = page.getByRole('navigation', { name: 'Taskbar' })
  for (const name of ['Files', 'Editor', 'Settings']) {
    await bar.getByRole('button', { name, exact: true }).click()
  }
  await bar.getByRole('button', { name: 'Command bar' }).click()
  await page.getByRole('combobox', { name: 'Search commands' }).fill('Scrolling')
  await page.getByRole('option', { name: 'Scrolling', exact: true }).click()
  await expect(strip(page).locator('.wos-win')).toHaveCount(4)
  await expect(focused(page)).toHaveAttribute('data-app-id', 'Settings')
  await expect.poll(() => offset(page)).toBeGreaterThan(0)
}

/** The active frame, the keyboard recipient and the centered column must be the same app. */
async function centered(page: Page, app: string) {
  const frame = focused(page)
  await expect(frame).toHaveAttribute('data-app-id', app)
  await expect.poll(() => frame.evaluate((el) => el.contains(document.activeElement))).toBe(true)
  await expect
    .poll(() =>
      frame.evaluate((el) => {
        const { left, right } = el.getBoundingClientRect()
        return Math.abs((left + right - innerWidth) / 2)
      }),
    )
    .toBeLessThan(1)
  return offset(page)
}

test.use({ viewport: { width: 1280, height: 480 } })

test('sideways wheel gestures settle on the same desktop columns as keyboard focus', async ({
  page,
}) => {
  await openStrip(page)
  const end = await offset(page)
  const panel = page.locator('.settings-panel')
  await panel.hover()
  await page.mouse.wheel(0, 120)
  await expect.poll(() => panel.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  expect(await offset(page)).toBe(end)

  // The panel contains overscroll. A sideways swipe still reaches the strip.
  await page.mouse.wheel(-430, 0)
  const editor = await centered(page, 'Editor')
  await page.mouse.wheel(-100, 0)
  const files = await centered(page, 'Files')
  expect(files).toBeLessThan(editor)
  await page.keyboard.press('Alt+Shift+KeyL')
  expect(await centered(page, 'Editor')).toBe(editor)
  await page.keyboard.press('Alt+Shift+Equal')
  await expect.poll(() => offset(page)).toBeGreaterThan(editor)
  const wider = await centered(page, 'Editor')

  await page.mouse.wheel(-2500, 0)
  await expect(focused(page)).toHaveAttribute('data-app-id', 'Terminal')
  await expect.poll(() => offset(page)).toBe(0)
  await expect(page.getByRole('textbox', { name: 'Terminal input' })).toBeFocused()
  // Ghostty also handles horizontal wheel events. The strip gets first refusal.
  await focused(page).locator('.wos-win-body').hover()
  await page.mouse.wheel(90, 0)
  expect(await centered(page, 'Files')).toBe(files)
  await page.mouse.wheel(120, 0)
  expect(await centered(page, 'Editor')).toBe(wider)
  expect(await page.evaluate(() => [scrollX, scrollY])).toEqual([0, 0])
})

test('native pans and wheel strokes settle with motion enabled', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await openStrip(page)
  await page.keyboard.press('Alt+Shift+KeyH')
  const editor = await centered(page, 'Editor')
  await page.keyboard.press('Alt+Shift+KeyH')
  const files = await centered(page, 'Files')
  await strip(page).evaluate((el, left) => el.scrollTo({ left, behavior: 'instant' }), editor - 80)
  expect(await centered(page, 'Editor')).toBe(editor)
  // A hover retry can scroll the title to the right edge and select Files before the wheel.
  await focused(page).locator('.wos-win-bar').hover({ scroll: 'none' })
  expect(await offset(page)).toBe(editor)
  await page.mouse.wheel(0, -120)
  expect(await centered(page, 'Files')).toBe(files)
  await page.keyboard.press('Alt+Shift+KeyL')
  expect(await centered(page, 'Editor')).toBe(editor)
})

test('hidden columns do not extend a one-window workspace’s native pan range', async ({ page }) => {
  await openStrip(page)
  const left = await offset(page)
  const grid = strip(page).locator('.wos-terminal-window .wos-win-body').first()
  const size = () => grid.evaluate((el) => [el.clientWidth, el.clientHeight])
  const original = await size()
  await page.getByRole('button', { name: 'Desktop 2', exact: true }).click()
  const tasks = page.getByRole('navigation', { name: 'Taskbar' })
  await tasks.getByRole('button', { name: 'Terminal', exact: true }).click({ modifiers: ['Shift'] })
  await expect(focused(page)).toHaveAttribute('data-app-id', 'Terminal')
  await expect(strip(page).locator('.wos-win:visible')).toHaveCount(1)
  await expect.poll(() => offset(page)).toBe(0)
  // A hidden column still needs its terminal grid dimensions, but cannot extend a native pan.
  const panRange = await strip(page).evaluate((el) => {
    const overflow = getComputedStyle(el).overflowX
    if (overflow === 'hidden' || overflow === 'clip') return 0
    return el.scrollWidth - el.clientWidth
  })
  expect(panRange).toBe(0)
  await expect(strip(page)).toHaveCSS('overflow-x', 'hidden')
  await expect(grid).toBeHidden()
  expect(await size()).toEqual(original)
  await page.getByRole('button', { name: 'Desktop 1', exact: true }).click()
  await expect(strip(page)).toHaveCSS('overflow-x', 'auto')
  await expect.poll(() => offset(page)).toBe(left)
  await expect(focused(page)).toHaveAttribute('data-app-id', 'Settings')
})

/** Two default columns use the full work area, leaving just their gap to pan across. */
async function expectShortStrip(page: Page) {
  const layer = strip(page)
  await expect(layer.locator('.wos-win:visible')).toHaveCount(2)
  await expect(layer).toHaveCSS('overflow-x', 'auto')
  const range = await layer.evaluate((el) => {
    el.scrollTo({ left: el.scrollWidth, behavior: 'instant' })
    return { maximum: el.scrollWidth - el.clientWidth, reached: el.scrollLeft }
  })
  expect(range).toEqual({ maximum: LayoutConst.DesktopGapPx, reached: LayoutConst.DesktopGapPx })
}

test('a four-column desktop cannot stretch the native range of a two-column desktop', async ({
  page,
}) => {
  await openStrip(page)
  const tasks = page.getByRole('navigation', { name: 'Taskbar' })
  const terminal = tasks.getByRole('button', { name: 'Terminal', exact: true })
  await terminal.click()
  await expect.poll(() => offset(page)).toBe(0)
  const longRange = await strip(page).evaluate((el) => el.scrollWidth - el.clientWidth)
  expect(longRange).toBeGreaterThan(LayoutConst.DesktopGapPx)
  await page.getByRole('button', { name: 'Desktop 2', exact: true }).click()
  await terminal.click({ modifiers: ['Shift'] })
  await expect(strip(page).locator('.wos-win:visible')).toHaveCount(1)
  await terminal.click({ modifiers: ['Shift'] })
  await expectShortStrip(page)
  await page.getByRole('button', { name: 'Desktop 1', exact: true }).click()
  await expect.poll(() => offset(page)).toBe(0)
  await expect
    .poll(() => strip(page).evaluate((el) => el.scrollWidth - el.clientWidth))
    .toBe(longRange)
})

test('minimized columns cannot stretch a shorter strip that still pans', async ({ page }) => {
  await openStrip(page)
  const tasks = page.getByRole('navigation', { name: 'Taskbar' })
  await tasks.getByRole('button', { name: 'Terminal', exact: true }).click()
  await expect.poll(() => offset(page)).toBe(0)
  // Activate without first bringing the offscreen buttons into the viewport.
  for (const app of ['Settings', 'Editor']) {
    const column = strip(page).locator(`[data-app-id="${app}"]`)
    await column.getByRole('button', { name: 'Minimize' }).dispatchEvent('click')
    await expect(column).toBeHidden()
  }
  await expectShortStrip(page)
})

test('the workspace preview keeps the last visible columns when another desktop takes over', async ({
  page,
}) => {
  await openStrip(page)
  const overview = page.getByRole('button', { name: 'All workspaces' })
  const first = page.getByRole('button', { name: 'Open Desktop 1' })
  const expectLastColumns = async () => {
    await expect(first.getByText('Editor', { exact: true })).toBeInViewport({ ratio: 0.9 })
    await expect(first.getByText('Settings', { exact: true })).toBeInViewport({ ratio: 0.9 })
    await expect(first.getByText('Terminal', { exact: true })).not.toBeInViewport()
  }
  await overview.click()
  await expectLastColumns()
  await page.getByRole('button', { name: 'Open Desktop 2' }).click()
  await expect.poll(() => offset(page)).toBe(0)
  await overview.click()
  await expectLastColumns()
  await first.click()
  await expect(focused(page)).toHaveAttribute('data-app-id', 'Settings')
  await expect(focused(page)).toBeInViewport({ ratio: 0.9 })
})

test('maximizing and minimizing columns lock only strips that cannot pan', async ({ page }) => {
  await openStrip(page)
  const left = await offset(page)
  await focused(page).getByRole('button', { name: 'Maximize' }).click()
  await expect(strip(page)).toHaveCSS('overflow-x', 'hidden')
  expect(await offset(page)).toBe(left)
  await focused(page).getByRole('button', { name: 'Restore' }).click()
  await expect(strip(page)).toHaveCSS('overflow-x', 'auto')
  for (const app of ['Settings', 'Editor', 'Files']) {
    await expect(focused(page)).toHaveAttribute('data-app-id', app)
    await focused(page).getByRole('button', { name: 'Minimize' }).click()
  }
  await expect(focused(page)).toHaveAttribute('data-app-id', 'Terminal')
  await expect(strip(page)).toHaveCSS('overflow-x', 'hidden')
  await expect.poll(() => offset(page)).toBe(0)
})
