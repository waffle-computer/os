import { expect, test, type Page } from '@playwright/test'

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
    await expect(screen.locator('img')).toHaveJSProperty('naturalWidth', 12)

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
test.describe('phone', () => {
  test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } })
  test('phone paints before scripts and styles', checkFirstPaint)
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
