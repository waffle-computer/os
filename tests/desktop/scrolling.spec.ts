import { expect, test, type Page } from '@playwright/test'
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
  await focused(page).locator('.wos-win-bar').hover()
  await page.mouse.wheel(0, -120)
  expect(await centered(page, 'Files')).toBe(files)
  await page.keyboard.press('Alt+Shift+KeyL')
  expect(await centered(page, 'Editor')).toBe(editor)
})

test('hidden columns do not extend a one-window workspace’s native pan range', async ({ page }) => {
  await openStrip(page)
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
})
