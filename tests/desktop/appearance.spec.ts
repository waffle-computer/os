import { expect, test, type Locator, type Page } from '@playwright/test'
import { closeButton, task } from '../e2e/desktop-controls'

const remote = 'https://raw.githubusercontent.com/**'
const still = {
  path: 'src/desktop/themes/stills/tokyo-night-1-winding-road.webp',
  contentType: 'image/webp',
  headers: { 'cross-origin-resource-policy': 'cross-origin' },
}
const panel = (page: Page) => page.getByRole('region', { name: 'Appearance' })
const button = (page: Page, name: string | RegExp) =>
  panel(page).getByRole('button', { name, exact: true })
const all = (page: Page) => button(page, /^All \d+ themes$/)
const status = (page: Page) => panel(page).getByRole('status')
const alert = (page: Page) => panel(page).getByRole('alert')
const desktop = (page: Page) => page.locator('#desktop')
const scroll = (page: Page) => panel(page).evaluate((el) => el.scrollTop)
const tap = (tile: Locator) => tile.tap()
const press = (tile: Locator) => tile.press('Enter')

test.beforeEach(async ({ page }) => {
  // The CSS background can report a second, zero-transfer cache hit for the decoded URL.
  const images = new Set<string>()
  page.on('request', (request) => {
    if (/\.(webp|jpe?g)$/.test(request.url())) images.add(request.url())
  })
  await page.goto('/')
  await expect(desktop(page)).toHaveCSS('background-image', /liftoff/)
  await expect(task(page, 'Settings')).toBeVisible()
  expect(Array.from(images)).toEqual([expect.stringContaining('liftoff')])
  await task(page, 'Settings').click()
  await expect(button(page, 'Tokyo Night')).toHaveAttribute('aria-pressed', 'true')
})

test.afterEach(async ({ page }) => {
  expect(await page.pageErrors()).toEqual([])
})

async function expectBusy(tile: Locator, name: string) {
  await expect(tile).toHaveAttribute('aria-busy', 'true')
  await expect(tile.getByText('Loading')).toBeVisible()
  await expect(tile).toBeEnabled()
  await expect(status(tile.page())).toHaveText(`Loading ${name}…`)
  await expect(status(tile.page())).toBeInViewport({ ratio: 1 })
  await expect(panel(tile.page()).locator('button[aria-busy=true]')).toHaveCount(1)
}

async function browse(page: Page, pick: typeof press) {
  await pick(all(page))
  await expect(button(page, 'Tokyo Night')).toBeFocused()
  const tiles = panel(page).locator('.settings-themes button')
  const original = await tiles.elementHandles()
  await button(page, 'White').scrollIntoViewIfNeeded()
  const offset = await scroll(page)
  expect(offset).toBeGreaterThan(0)
  for (const name of ['Starship', 'Vantablack', 'White']) {
    const tile = button(page, name)
    await pick(tile)
    await expect(tile).toHaveAttribute('aria-pressed', 'true')
    await expect(tile).toBeFocused()
    await expect(desktop(page)).toHaveAttribute('data-theme', name.toLowerCase())
    await expect(tiles.and(page.locator('[aria-pressed=true]'))).toHaveCount(1)
    expect(await scroll(page)).toBe(offset)
  }
  expect(
    await Promise.all(original.map((el) => el.evaluate((node) => node.isConnected))),
  ).not.toContain(false)
  await page.keyboard.press('Escape')
  await expect(all(page)).toBeFocused()
  await expect(button(page, 'White')).toHaveAttribute('aria-pressed', 'true')
  await pick(all(page))
  await expect(button(page, 'White')).toBeFocused()
  await pick(button(page, 'Back'))
  await expect(all(page)).toBeFocused()
}

async function retry(page: Page, pick: typeof press) {
  const swirl = button(page, 'Swirl buck')
  const other = button(page, 'Omakub')
  let attempts = 0
  await page.route(remote, (route) => {
    attempts++
    return attempts === 1 ? route.abort() : route.fulfill(still)
  })
  await expect(swirl.locator('img')).toBeVisible()
  await expect(swirl).not.toHaveAttribute('aria-description')
  await pick(swirl)
  await expect(alert(page)).toHaveText("Couldn't load Swirl buck. Select it to try again.")
  await expect(alert(page)).toBeInViewport({ ratio: 1 })
  await expect(swirl.getByText('Retry')).toBeVisible()
  await expect(swirl).toHaveAttribute('aria-busy', 'false')
  await expect(desktop(page)).toHaveCSS('background-image', /liftoff/)
  await pick(swirl)
  await expect(swirl).toHaveAttribute('aria-pressed', 'true')
  await expect(desktop(page)).toHaveCSS('background-image', /swirl-buck/)
  await expect(alert(page)).toHaveCount(0)
  await pick(button(page, 'Liftoff'))
  await expect(swirl.getByText('Loaded earlier')).toBeVisible()
  await expect(swirl).toHaveAttribute('aria-description', 'Loaded earlier this session')
  await expect(other).not.toHaveAttribute('aria-description')
  await page.reload()
  await task(page, 'Settings').click()
  await expect(swirl).toBeVisible()
  await expect(swirl).not.toHaveAttribute('aria-description')
  await expect(swirl).not.toContainText(/download|loaded earlier/i)
}

async function supersede(page: Page, pick: typeof press) {
  const release = Promise.withResolvers<void>()
  const requested = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<void>()
  const slow = button(page, 'Swirl buck')
  const winner = button(page, 'Winding road')
  await page.route(remote, async (route) => {
    requested.resolve()
    await release.promise
    await route.fulfill(still)
    finished.resolve()
  })
  try {
    await pick(slow)
    await requested.promise
    await expectBusy(slow, 'Swirl buck')
    await expect(slow).toHaveAttribute('aria-pressed', 'false')
    await expect(button(page, 'Liftoff')).toHaveAttribute('aria-pressed', 'true')
    await expect(desktop(page)).toHaveCSS('background-image', /liftoff/)
    await pick(winner)
    await expect(winner).toHaveAttribute('aria-pressed', 'true')
    await expect(status(page)).toBeEmpty()
  } finally {
    release.resolve()
  }
  await finished.promise
  await expect(desktop(page)).toHaveCSS('background-image', /winding-road/)
  await expect(slow).not.toHaveAttribute('aria-description')
  await expect(alert(page)).toHaveCount(0)
}

for (const phone of [false, true]) {
  test.describe(phone ? 'narrow phone' : 'desktop', () => {
    const pick = phone ? tap : press
    test.use({
      viewport: phone ? { width: 320, height: 680 } : { width: 1280, height: 800 },
      isMobile: phone,
      hasTouch: phone,
    })
    test('three theme picks preserve the open gallery, focus and scroll', async ({ page }) =>
      browse(page, pick))
    test('only the latest wallpaper can replace the current image', async ({ page }) =>
      supersede(page, pick))
    test('retry a failed download and mark only decoded full images', async ({ page }) =>
      retry(page, pick))
  })
}

test('an unfeatured theme keeps loading across Back and closing Settings', async ({ page }) => {
  const release = Promise.withResolvers<void>()
  const requested = Promise.withResolvers<void>()
  const tile = panel(page).locator('.settings-themes').getByRole('button', { name: 'Kanagawa' })
  await all(page).click()
  await tile.locator('img').evaluate((img: HTMLImageElement) => img.decode())
  await page.route('**/kanagawa-1-kanagawa-*.webp', async (route) => {
    requested.resolve()
    await release.promise
    await route.continue()
  })
  try {
    await tile.click()
    await requested.promise
    await expectBusy(tile, 'Kanagawa')
    await button(page, 'Back').click()
    await expect(tile).toHaveCount(0)
    await expect(status(page)).toHaveText('Loading Kanagawa…')
    await closeButton(page.locator('.wos-win[data-app-id="Settings"]')).click()
    await expect(panel(page)).toHaveCount(0)
    await task(page, 'Settings').click()
    await expect(status(page)).toHaveText('Loading Kanagawa…')
    await expect(desktop(page)).toHaveAttribute('data-theme', 'tokyo-night')
  } finally {
    release.resolve()
  }
  await expect(tile).toHaveAttribute('aria-pressed', 'true')
  await expect(status(page)).toBeEmpty()
  await expect(desktop(page)).toHaveAttribute('data-theme', 'kanagawa')
})

test('a failed theme retries in place and a command clears an old error', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 680 })
  await all(page).click()
  const tile = button(page, 'Everforest')
  await tile.locator('img').evaluate((img: HTMLImageElement) => img.decode())
  await page.route('**/everforest-1-the-cedar-path-*.webp', (route) => route.abort(), { times: 1 })
  await tile.press('Enter')
  await expect(alert(page)).toHaveText("Couldn't load Everforest. Select it to try again.")
  await expect(alert(page)).toBeInViewport({ ratio: 1 })
  await expect(tile).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(tile).toHaveAttribute('aria-pressed', 'true')
  await expect(tile).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(all(page)).toBeFocused()
  await page.route(remote, (route) => route.abort())
  await button(page, 'The basalt ravine').click()
  await expect(alert(page)).toContainText('The basalt ravine')
  await task(page, 'Command bar').click()
  await page.getByRole('combobox', { name: 'Search commands' }).fill('Nord')
  await page.getByRole('option', { name: 'Nord', exact: true }).click()
  await expect(desktop(page)).toHaveAttribute('data-theme', 'nord')
  await expect(alert(page)).toHaveCount(0)
})

test('a corrupt upload asks for a different file and leaves the selection alone', async ({
  page,
}) => {
  const chooser = page.waitForEvent('filechooser')
  await button(page, 'Add wallpaper').click()
  const file = await chooser
  await file.setFiles({ name: 'bad.png', mimeType: 'image/png', buffer: Buffer.from('invalid') })
  await expect(alert(page)).toHaveText("Couldn't load your image. Choose another file.")
  await expect(panel(page).getByText('Retry')).toHaveCount(0)
  await expect(button(page, 'Liftoff')).toHaveAttribute('aria-pressed', 'true')
})

test('an unsupported upload leaves the loading tile and its request in place', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 680 })
  const gate = Promise.withResolvers<void>()
  const tile = button(page, 'Swirl buck')
  await page.route(remote, async (route) => {
    await gate.promise
    await route.fulfill(still)
  })
  try {
    await tile.click()
    await expectBusy(tile, 'Swirl buck')
    const chooser = page.waitForEvent('filechooser')
    await button(page, 'Add wallpaper').click()
    const file = await chooser
    await file.setFiles({
      name: 'photo.heic',
      mimeType: 'image/heic',
      buffer: Buffer.from('photo'),
    })
    await expect(alert(page)).toContainText('Choose a PNG')
    await expect(alert(page)).toBeInViewport({ ratio: 1 })
    await expectBusy(tile, 'Swirl buck')
    await expect(desktop(page)).toHaveCSS('background-image', /liftoff/)
  } finally {
    gate.resolve()
  }
  await expect(tile).toHaveAttribute('aria-pressed', 'true')
  await expect(desktop(page)).toHaveCSS('background-image', /swirl-buck/)
  await expect(alert(page)).toContainText('Choose a PNG')
  await button(page, 'Liftoff').click()
  await expect(alert(page)).toHaveCount(0)
  await expect(desktop(page)).toHaveCSS('background-image', /liftoff/)
})
