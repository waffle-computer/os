import { test as base, expect, type Page } from '@playwright/test'
import type { Runtime } from '@waffle-os/runtime'
import type { Session } from '../../src/session/session'

export async function ready(page: Page) {
  await expect(page.getByRole('status')).toContainText('Ready')
  await expect(page.locator('#usage')).toContainText('/home/user · OPFS')
}

export async function open(page: Page) {
  await page.goto('/')
  await ready(page)
}

// Read the live module from the production page. No test globals or debug routes ship.
export interface Fixture extends Pick<
  Session,
  'attached' | 'run' | 'checkpoint' | 'runCaptured' | 'listPrograms' | 'installProgram'
> {
  runtime: Runtime
  platform: ConstructorParameters<typeof Session>[0]
}

export function current(page: Page) {
  return page.evaluateHandle(async () => {
    const url = performance
      .getEntriesByType('resource')
      .find((entry) => /\/assets\/browser-(?!workspace-disk-)/.test(entry.name))?.name
    if (!url) throw new Error('Session module did not load')
    const app = (await import(url)) as { session: Fixture }
    return app.session
  })
}

export async function reset(page: Page, confirm = true) {
  await page.getByRole('button', { name: 'Reset home' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('/home/user')
  await dialog.getByRole('button', { name: confirm ? 'Delete home' : 'Cancel' }).click()
}

export async function closeSession(page: Page) {
  await page.getByRole('button', { name: 'Packages' }).click()
  await page.getByRole('button', { name: 'Close session' }).click()
}

// Ephemeral WebKit contexts deny OPFS. Playwright removes the fresh profile on close.
export const test = base.extend({
  context: async ({ browserName, playwright, baseURL, context, hasTouch, viewport }, use) => {
    if (browserName !== 'webkit') return use(context)
    const persistent = await playwright.webkit.launchPersistentContext('', {
      baseURL,
      hasTouch,
      viewport,
    })
    try {
      await use(persistent)
    } finally {
      await persistent.close()
    }
  },
})
