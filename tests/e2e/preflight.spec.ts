import { expect } from '@playwright/test'
import { ready, test } from './workspace'

test('no isolation refuses startup with recovery instructions', async ({ page }) => {
  await page.route('/', async (route) => {
    const response = await route.fetch()
    const headers = response.headers()
    delete headers['cross-origin-embedder-policy']
    await route.fulfill({ response, headers })
  })
  await page.goto('/')
  await expect(page.getByRole('status')).toContainText('Cross-origin isolation')
  await expect(page.getByRole('status')).toContainText('HTTPS')
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible()
})

test('the live support probe requires shared memory', async ({ page }) => {
  await page.addInitScript(() =>
    Object.defineProperty(globalThis, 'SharedArrayBuffer', { value: undefined }),
  )
  await page.goto('/')
  await expect(page.getByRole('status')).toContainText('SharedArrayBuffer')
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible()
})

test('blocked OPFS reports failure and Retry opens the same workspace', async ({
  page,
  context,
}) => {
  const opfs = '**/opfs-io-worker-*.js'
  await context.route(opfs, async (route) => {
    const response = await route.fetch()
    const deny =
      'navigator.storage.getDirectory = async () => { throw new DOMException("OPFS blocked", "NotAllowedError") }'
    await route.fulfill({
      response,
      headers: { ...response.headers(), 'cache-control': 'no-store' },
      body: deny + ';\n' + (await response.text()),
    })
  })
  await page.goto('/')
  await expect(page.getByRole('status')).toContainText('OPFS blocked')
  await expect(page.getByRole('status')).toContainText('storage enabled')
  await expect(page.getByRole('button', { name: 'Reset home' })).toBeHidden()
  await context.unroute(opfs)
  await page.getByRole('button', { name: 'Retry' }).click()
  await ready(page)
})
