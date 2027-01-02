import { expect, type Page } from '@playwright/test'
import { navigate } from './navigation'
import { DENIED, failOpens } from './opfs-failures'
import {
  confirmBar,
  expectNoHostPrompt,
  ready,
  SESSION_MODULE,
  test,
  WorkspaceProfile,
} from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })

/** The failure is offered once, in the confirm bar, with a Retry that holds keyboard focus. */
async function expectRetryBanner(page: Page, text: string | RegExp) {
  const banner = confirmBar(page, 'error')
  await expect(banner).toBeVisible()
  await expect(banner).toContainText(text)
  await expect(banner.locator('[data-action="retry"]')).toBeVisible()
  await expect(banner).toBeFocused()
  await expectNoHostPrompt(page)
}

test('no isolation refuses startup with recovery instructions', async ({ page }) => {
  await page.route('/', async (route) => {
    const response = await route.fetch()
    const headers = response.headers()
    delete headers['cross-origin-embedder-policy']
    await route.fulfill({ response, headers })
  })
  await navigate(page, '/')
  await expect(page.getByRole('status')).toContainText('Cross-origin isolation')
  await expect(page.getByRole('status')).toContainText('HTTPS')
  await expectRetryBanner(page, 'Cross-origin isolation')
})

test('a system that cannot load says why, then what to do, each in its own sentence', async ({
  page,
}) => {
  await page.route(SESSION_MODULE, (route) => route.abort())
  await navigate(page, '/')
  // The browser's own message, which may lack a full stop.
  const message = /\S[.!?] Open this page in its own HTTPS tab and retry\.$/
  await expect(page.getByRole('status')).toHaveText(message)
  await expectRetryBanner(page, await page.getByRole('status').innerText())
})

test('the live support probe requires shared memory', async ({ page }) => {
  await page.addInitScript(() =>
    Object.defineProperty(globalThis, 'SharedArrayBuffer', { value: undefined }),
  )
  await navigate(page, '/')
  await expect(page.getByRole('status')).toContainText('SharedArrayBuffer')
  await expectRetryBanner(page, 'SharedArrayBuffer')
})

test('blocked OPFS reports failure and Retry opens the same workspace', async ({
  page,
  context,
}) => {
  const opens = await failOpens(context, 1, DENIED)
  await navigate(page, '/')
  await expect(page.getByRole('status')).toContainText(DENIED.message)
  await expect(page.getByRole('status')).toContainText('storage enabled')
  await expectRetryBanner(page, DENIED.message)
  expect(opens()).toBe(1)
  await page.keyboard.press('Enter')
  await ready(page)
  expect(opens()).toBe(2)
})
