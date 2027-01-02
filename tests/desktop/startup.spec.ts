import { expect, test, type Locator, type Page } from '@playwright/test'
import { screenshotCanvas } from '../e2e/screenshot'

async function hold(page: Page, pattern: string) {
  const gate = Promise.withResolvers<void>()
  const requested = Promise.withResolvers<void>()
  await page.route(pattern, async (route) => {
    requested.resolve()
    await gate.promise
    await route.continue()
  })
  return { requested: requested.promise, release: gate.resolve }
}

const terminal = (page: Page) => page.getByRole('textbox', { name: 'Terminal input' })
const BLACK = 0
const WHITE = 255

async function checkMark(image: Locator, ink: typeof BLACK | typeof WHITE) {
  const icon = image.page().locator('link[rel="icon"]')
  await expect(icon).toHaveAttribute('href', /^data:image\/svg\+xml[;,]/)
  await expect(image).toHaveAttribute('src', (await icon.getAttribute('href'))!)
  await expect(image).toHaveAttribute('alt', '')
  await expect(image).toBeVisible()
  const pixels = await image.evaluate(async (img: HTMLImageElement) => {
    await img.decode()
    const context = document.createElement('canvas').getContext('2d')!
    context.drawImage(img, 0, 0, 20, 20)
    const pixel = (row: number) => Array.from(context.getImageData(10, row, 1, 1).data)
    return { center: pixel(10), gap: pixel(6) }
  })
  expect(pixels).toEqual({ center: [ink, ink, ink, 255], gap: [0, 0, 0, 0] })
}

async function checkFirstPaint({ page }: { page: Page }) {
  const viewport = page.viewportSize()!
  const scripts = await hold(page, '**/*.js')
  const styles = await hold(page, '**/*.css')
  const fonts = await hold(page, '**/*.woff2')
  try {
    await page.goto('/', { waitUntil: 'commit' })
    await scripts.requested
    const screen = page.getByRole('region', { name: 'Waffle OS' })
    const status = screen.getByRole('status')
    await expect(status).toHaveText('Loading desktop preview…')
    await expect(status).toBeVisible()
    await expect(screen).toHaveCSS('background-color', 'rgb(17, 19, 26)')
    expect(await screen.boundingBox()).toEqual({ x: 0, y: 0, ...viewport })
    await checkMark(screen.locator('img'), WHITE)

    scripts.release()
    await styles.requested
    await expect(status).toBeVisible()
    await expect(terminal(page)).toHaveCount(0)
    styles.release()
    await fonts.requested
    await expect(page.getByRole('navigation', { name: 'Taskbar' })).toBeVisible()
    await expect(screen).toHaveCount(0)
  } finally {
    scripts.release()
    styles.release()
    fonts.release()
  }
  await expect(terminal(page)).toBeVisible()
  await expect(page.locator('.wos-win')).toHaveCount(1)
}

test('desktop paints before scripts and styles', checkFirstPaint)

test('Escape returns to the terminal that finished opening behind a context menu', async ({
  page,
}) => {
  const emulator = await hold(page, '**/ghostty-vt-*.wasm')
  const menu = page.getByRole('menu', { name: 'Desktop' })
  try {
    await page.goto('/', { waitUntil: 'commit' })
    await emulator.requested
    await expect(page.locator('.fixture-terminal')).toBeFocused()
    await page.mouse.click(10, 150, { button: 'right' })
    await expect(menu.getByRole('menuitem', { name: 'New terminal' })).toBeFocused()
  } finally {
    emulator.release()
  }
  await expect(terminal(page)).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: 'New terminal' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(terminal(page)).toBeFocused()
})

test('the menu, command bar and lock follow the desktop color scheme', async ({ page }) => {
  await page.goto('/')
  await expect(terminal(page)).toBeVisible()
  const menu = page.getByRole('button', { name: 'Waffle OS menu' })
  await checkMark(menu.locator('.waffle-mark'), WHITE)
  await page.getByRole('button', { name: 'Command bar' }).click()
  await checkMark(page.locator('.command-footer .waffle-mark'), WHITE)
  await page.getByRole('combobox', { name: 'Search commands' }).fill('Catppuccin Latte')
  await page.getByRole('option', { name: 'Catppuccin Latte' }).click()
  await expect(menu).toHaveCSS('color-scheme', 'light')
  await checkMark(menu.locator('.waffle-mark'), BLACK)
  await menu.click()
  await page.getByRole('menuitem', { name: 'Lock screen' }).click()
  await checkMark(page.locator('.lock-clock .waffle-mark'), BLACK)
  await page.locator('.lock-clock').click()
  await checkMark(page.locator('.unlock-box .waffle-mark'), BLACK)
  await page.getByRole('button', { name: 'Unlock' }).click()
  await expect(terminal(page)).toBeFocused()
})

async function markInk(mark: Locator) {
  await using shot = await screenshotCanvas(mark)
  return await shot.evaluate((ctx) => {
    const { width, height } = ctx.canvas
    return Array.from(ctx.getImageData(width / 2, height / 2, 1, 1).data.slice(0, 3))
  })
}

test.describe('phone', () => {
  test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } })
  test('phone paints before scripts and styles', checkFirstPaint)

  test('the menu mark stays visible when the embedded SVG uses the opposite scheme', async ({
    page,
  }) => {
    await page.goto('/')
    await expect(terminal(page)).toBeVisible()
    const menu = page.getByRole('button', { name: 'Waffle OS menu' })
    const mark = menu.locator('.waffle-mark')
    // Mobile Safari can paint an embedded image with the browser's scheme instead of the app's.
    await mark.evaluate((image) => {
      image.style.colorScheme = 'light'
    })
    await expect(menu).toHaveCSS('color-scheme', 'dark')
    expect(await markInk(mark)).toEqual([WHITE, WHITE, WHITE])
    await page.getByRole('button', { name: 'Command bar', exact: true }).tap()
    await page.getByRole('combobox', { name: 'Search commands' }).fill('Catppuccin Latte')
    await page.getByRole('option', { name: 'Catppuccin Latte' }).tap()
    await expect(menu).toHaveCSS('color-scheme', 'light')
    await mark.evaluate((image) => {
      image.style.colorScheme = 'dark'
    })
    expect(await markInk(mark)).toEqual([BLACK, BLACK, BLACK])
  })
})

for (const asset of ['js', 'css']) {
  test(`a failed ${asset} request offers a working retry`, async ({ page }) => {
    await page.route('**/*.' + asset, (route) => route.abort(), { times: 1 })
    await page.goto('/')
    await expect(page.getByRole('alert')).toContainText("The desktop preview couldn't start.")
    await expect(page.getByRole('status')).toHaveCount(0)
    await expect(terminal(page)).toHaveCount(0)
    await page.getByRole('link', { name: 'Retry' }).click()
    await expect(terminal(page)).toBeVisible()
    await expect(page.getByRole('alert')).toHaveCount(0)
  })
}
