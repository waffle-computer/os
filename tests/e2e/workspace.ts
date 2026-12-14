import { test as base, expect, type Page } from '@playwright/test'
import type { Runtime } from '@waffle-os/runtime'
import type { Session } from '../../src/session/session'

export async function screen(page: Page) {
  return page.evaluate(async () => {
    const url = performance
      .getEntriesByType('resource')
      .find((entry) => /\/assets\/desktop-.*\.js$/.test(entry.name))?.name
    if (!url) return ''
    const { visibleLines } = (await import(url)) as { visibleLines(): readonly string[] }
    return visibleLines()
      .map((line) => line.trimEnd())
      .join('\n')
      .trimEnd()
  })
}

export async function ready(page: Page) {
  await expect(page.getByRole('status')).toContainText('Ready')
  await expect(page.getByRole('status')).toContainText('/home/user · OPFS')
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
}

export async function open(page: Page, url = '/') {
  await page.goto(url)
  await ready(page)
}

// Read the live module from the production page. No test globals or debug routes ship.
export interface Fixture extends Pick<
  Session,
  | 'attached'
  | 'resetHome'
  | 'close'
  | 'state'
  | 'run'
  | 'checkpoint'
  | 'runCaptured'
  | 'status'
  | 'listPrograms'
  | 'installProgram'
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
  await page.keyboard.type('reset')
  await page.keyboard.press('Enter')
  await expect.poll(() => screen(page)).toMatch(/reboot\? \[y\/N\]$/)
  await page.keyboard.type(confirm ? 'y' : 'n')
  await page.keyboard.press('Enter')
  if (!confirm) await ready(page)
}

export async function halted(page: Page) {
  await expect
    .poll(async () => (await screen(page)).replace(/\s/g, ''))
    .toMatch(/Systemhalted\.PressEntertobootagain:$/)
}

export async function closeSession(page: Page) {
  await page.keyboard.type('exit')
  await page.keyboard.press('Enter')
  await halted(page)
}

// Exercise each engine’s disk-backed OPFS. Playwright deletes the profile on close.
export const test = base.extend({
  context: async ({ browserName, playwright, baseURL, hasTouch, viewport }, use) => {
    const persistent = await playwright[browserName].launchPersistentContext('', {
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
