import { test as base, expect, type Page } from '@playwright/test'
import type { Runtime } from '@waffle-os/runtime'
import type { Session } from '../../src/session/session'
import { Phase } from '../../src/session/state'
import { SHELL_QUERY_PARAM } from '../../src/ui/shell/mode'
import { ShellMode, type ShellModeValue } from '../../src/wm'

/** Host prompts live only in the confirm bar; a terminal never shows them. */
const HOST_PROMPT = /Press Enter to|Take over or retry/
const SESSION_MODULE = /\/assets\/browser-(?!workspace-disk-)/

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
  await expect(page.getByRole('status')).toContainText('Ready', { timeout: 60_000 })
  await expect(page.getByRole('status')).toContainText('/home/user · OPFS')
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/~ \$$/)
}

/** `url` with the shell mode pinned, unless it already names one. */
export function shellUrl(url: string, mode: ShellModeValue): string {
  const absolute = /^https?:/.test(url)
  const parsed = new URL(url, 'http://localhost')
  if (!parsed.searchParams.has(SHELL_QUERY_PARAM)) parsed.searchParams.set(SHELL_QUERY_PARAM, mode)
  if (absolute) return parsed.href
  return `${parsed.pathname}${parsed.search}${parsed.hash}`
}

/** Boots `url` in Console mode (or `mode`) and waits for a ready shell prompt. */
export async function open(page: Page, url = '/', mode: ShellModeValue = ShellMode.Console) {
  await page.goto(shellUrl(url, mode))
  await ready(page)
}

// Read the live module from the production page. No test globals or debug routes ship.
export interface Fixture extends Pick<
  Session,
  | 'attached'
  | 'resetHome'
  | 'close'
  | 'state'
  | 'checkpoint'
  | 'status'
  | 'listPrograms'
  | 'installProgram'
  | 'openWayland'
  | 'releaseWorkspace'
  | 'eraseWorkspace'
> {
  runtime: Runtime
  platform: ConstructorParameters<typeof Session>[0]
}

export function current(page: Page) {
  return page.evaluateHandle(async (source) => {
    const url = performance
      .getEntriesByType('resource')
      .find((entry) => new RegExp(source).test(entry.name))?.name
    if (!url) throw new Error('Session module did not load')
    const app = (await import(url)) as { session: Fixture }
    return app.session
  }, SESSION_MODULE.source)
}

/** Wait until a freshly opened page has loaded the session module that `current` reads. */
export async function loaded(page: Page) {
  await page.waitForFunction(
    (source) =>
      performance.getEntriesByType('resource').some((entry) => new RegExp(source).test(entry.name)),
    SESSION_MODULE.source,
    { timeout: 60_000 },
  )
}

export async function sessionState(page: Page) {
  const session = await current(page)
  return session.evaluate(({ state }) => ({
    phase: state.phase,
    wait: state.wait,
    bootId: state.bootId,
    message: state.message,
  }))
}

export async function phase(page: Page) {
  return (await sessionState(page)).phase
}

/** Opens `url` in a second page of the leader's browser and waits until it follows the leader. */
export async function follower(leader: Page, url = '/') {
  const page = await leader.context().newPage()
  await page.goto(url)
  await loaded(page)
  await expect.poll(() => phase(page), { timeout: 60_000 }).toBe(Phase.Following)
  return page
}

export function confirmBar(page: Page, id?: string) {
  const selector = id ? `[role="alertdialog"][data-confirm-id="${id}"]` : '[role="alertdialog"]'
  return page.locator(selector)
}

export async function reset(page: Page, confirm = true) {
  await page.keyboard.type('reset')
  await page.keyboard.press('Enter')
  const bar = confirmBar(page, 'reset-home')
  await expect(bar).toBeVisible({ timeout: 30_000 })
  await bar.locator(`[data-action="${confirm ? 'confirm' : 'cancel'}"]`).click()
  if (!confirm) {
    await expect(bar).toBeHidden()
    await expect.poll(() => screen(page)).toMatch(/~ \$$/)
  }
}

/** The halted banner is shown (and takes Enter); the terminal shows no prompt of its own. */
export async function halted(page: Page) {
  const banner = confirmBar(page, 'halted')
  await expect(banner).toBeVisible({ timeout: 30_000 })
  await expect(banner).toContainText(/System halted(?: \(CPU stopped\))?\./)
  await expectNoHostPrompt(page)
}

export async function expectNoHostPrompt(page: Page) {
  expect(await screen(page)).not.toMatch(HOST_PROMPT)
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
