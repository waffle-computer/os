import { expect, type Page } from '@playwright/test'
import { BUILD_META } from '../../scripts/preview-contract'
import { CHECKING_UPDATE, RELOAD, UPDATED } from '../../src/update/panic'
import { navigate } from './navigation'
import { command, screen } from './console'
import { Phase } from '../../src/session/state'
import {
  follower,
  loaded,
  mirrorReady,
  open,
  phase,
  ready,
  sessionState,
  test,
  WorkspaceProfile,
} from './workspace'
import { Scenario, startServers, switchSite, Target } from './update-proxy'

test.use({ workspaceProfile: WorkspaceProfile.Cold })

const HANG_CAP = 180_000
let stages: Awaited<ReturnType<typeof startServers>>
test.beforeAll(async () => {
  test.setTimeout(HANG_CAP)
  stages = await startServers()
})
test.afterAll(async () => {
  await stages?.stop()
})

type Site = Awaited<ReturnType<typeof switchSite>>

async function cross(page: Page, site: Site, path = '/?shell=console#home') {
  test.setTimeout(HANG_CAP)
  const events: string[] = []
  page.on('console', (message) => {
    if (message.text().startsWith('update-test ')) events.push(message.text())
  })
  await page.addInitScript(() => {
    window.addEventListener('vite:preloadError', (event) =>
      console.log('update-test vite', String(event.payload)),
    )
    window.addEventListener(
      'error',
      (event) => {
        const element = event.target
        if (element instanceof HTMLLinkElement) console.log('update-test link', element.href)
        if (element instanceof HTMLScriptElement) console.log('update-test script', element.src)
      },
      true,
    )
  })
  const target = site.origin + path
  await Promise.all([navigate(page, target), site.switch()])
  return events
}

/**
 * One missing file proves the update, and the page stops checking there. Only an isolated target is
 * sure to be that file: when everything expired at once, another file of its loader can answer first.
 */
function expectProof(site: Site, scenario: Scenario) {
  const heads = site.requests.filter((r) => r.method === 'HEAD')
  if (scenario === Scenario.Isolated) {
    expect(heads).toEqual([{ method: 'HEAD', path: site.target, status: 404 }])
    return heads
  }
  expect(heads).not.toEqual([])
  for (const { path, status } of heads) {
    expect(status).toBe(404)
    expect(site.loader).toContain(path)
  }
  const paths = heads.map((r) => r.path)
  expect(new Set(paths).size).toBe(paths.length)
  return heads
}

function button(page: Page, name = RELOAD) {
  return page.getByRole('button', { name, exact: true })
}

async function accept(page: Page, label = RELOAD) {
  const original = page.url()
  const meta = page.locator(`meta[name="${BUILD_META}"]`)
  const id = await meta.getAttribute('content')
  const action = button(page, label)
  await action.focus()
  await Promise.all([
    page.waitForEvent('framenavigated', (frame) => frame === page.mainFrame()),
    action.press('Enter'),
  ])
  await ready(page)
  expect(page.url()).toBe(original)
  await expect(meta).not.toHaveAttribute('content', id!)
}

test('an old network import survives the cutover with retained files', async ({ page }) => {
  await using site = await switchSite(stages, 'runtime', Scenario.Retain)
  await cross(page, site)
  await ready(page)
  expect(site.requests).toContainEqual({ method: 'GET', path: site.target, status: 200 })
  expect(site.requests.filter((r) => r.method === 'HEAD')).toEqual([])
  expect(site.documents).toBe(1)
})

const networkIsolated: readonly string[] = [
  'dns-forwarder',
  'local-listener',
  Target.NetworkDependency,
]
// Boot needs all three. Wafflify's loader is a static import of the process broker.
const bootIsolated: readonly string[] = ['process-broker', 'supervisor', Target.Wafflify]
const isolated: readonly string[] = ['terminal-io'].concat(networkIsolated, bootIsolated)
for (const name of ['index', 'desktop', 'style', 'browser', 'runtime', 'boot-system'].concat(
  isolated,
)) {
  test(`an expired ${name} offers one explicit reload`, async ({ page }) => {
    const scenario = isolated.includes(name) ? Scenario.Isolated : Scenario.Expire
    await using site = await switchSite(stages, name, scenario)
    const events = await cross(page, site)
    await expect(button(page)).toBeVisible()
    await expect(page.locator('#bootloader')).toBeHidden()
    await expect(page.getByText(UPDATED, { exact: false }).first()).toBeVisible()
    await expect(page.locator('#panic')).not.toContainText('Kernel panic')
    expect(site.requests).toContainEqual({ method: 'GET', path: site.target, status: 404 })
    await expect(button(page, 'Retry')).toHaveCount(0)
    const heads = expectProof(site, scenario)
    if (scenario === Scenario.Isolated) {
      if (networkIsolated.includes(name)) {
        expect(site.requests).toContainEqual({ method: 'GET', path: site.network, status: 200 })
      }
      expect(
        site.requests
          .filter((r) => r.path.startsWith('/assets/') && r.status === 404)
          .every((r) => r.path === site.target),
      ).toBe(true)
      console.log('Isolated load', test.info().project.name, site.target, events, heads)
    }
    if (name === Target.NetworkDependency) expect(site.required).toContain(site.target)
    expect(events.some((event) => event.includes(site.target))).toBe(true)
    if (name !== 'index') expect(events.some((event) => event.includes('vite'))).toBe(true)
    await test.info().attach('load evidence', {
      body: JSON.stringify({ events, heads, requests: site.requests }),
      contentType: 'application/json',
    })
    expect(site.documents).toBe(1)
    await accept(page)
    expect(site.documents).toBe(2)
    expect(site.requests.some((r) => r.method === 'POST')).toBe(false)
  })
}

test('an expired session offers one explicit reload when the console fails first', async ({
  page,
}) => {
  await using site = await switchSite(stages, 'browser', Scenario.ConsoleFirst)
  await cross(page, site)
  await expect(page.getByText(CHECKING_UPDATE).first()).toBeVisible()
  expect(site.requests).toContainEqual({ method: 'GET', path: site.emulator, status: 404 })
  site.answer()
  await expect(button(page)).toBeVisible()
  await expect(page.getByText(UPDATED, { exact: false }).first()).toBeVisible()
  await expect(page.getByText(CHECKING_UPDATE)).toHaveCount(0)
  await expect(page.locator('#panic')).toBeHidden()
  expectProof(site, Scenario.ConsoleFirst)
  expect(site.documents).toBe(1)
  await accept(page)
  expect(site.documents).toBe(2)
})

test('a stalled session import cannot hide a console failure', async ({ page }) => {
  await using site = await switchSite(stages, 'browser', Scenario.ConsoleFirst)
  await cross(page, site)
  await expect(page.getByText(CHECKING_UPDATE).first()).toBeVisible()
  const panic = page.locator('#panic')
  await expect(panic).toContainText('Kernel panic')
  await expect(panic).toContainText(site.emulator)
  await expect(page.getByText(CHECKING_UPDATE)).toHaveCount(0)

  const refused = page.waitForResponse((response) => response.url().endsWith(site.target))
  site.answer()
  expect((await refused).status()).toBe(404)
  await expect(panic).toContainText('Kernel panic')
  await expect(button(page)).toHaveCount(0)

  // The controls work. The boot menu's own file is gone too, and that load offers the update.
  await page.keyboard.press('F2')
  await expect(button(page)).toBeVisible()
  const checked = site.requests.filter((r) => r.method === 'HEAD').map((r) => r.path)
  expect(checked).not.toContain(site.target)
  expect(site.documents).toBe(1)
})

for (const [name, scenario] of [
  ['bootloader', Scenario.Expire],
  ['mode', Scenario.Isolated],
] as const) {
  test(`an expired ${name} offers one explicit reload and hides the firmware overlay`, async ({
    page,
  }) => {
    await using site = await switchSite(stages, name, scenario)
    const events = await cross(page, site, '/?boot=menu#home')
    await expect(page.locator('#bootloader')).toBeHidden()
    await expect(button(page)).toBeVisible()
    await expect(page.getByText(UPDATED, { exact: false }).first()).toBeVisible()
    await expect(page.locator('#panic')).not.toContainText('Kernel panic')
    expect(site.requests).toContainEqual({ method: 'GET', path: site.target, status: 404 })
    expectProof(site, scenario)
    expect(events.some((event) => event.includes(site.target))).toBe(true)
    expect(site.documents).toBe(1)

    const original = page.url()
    const meta = page.locator(`meta[name="${BUILD_META}"]`)
    const id = await meta.getAttribute('content')
    const action = button(page)
    await action.focus()
    await Promise.all([
      page.waitForEvent('framenavigated', (frame) => frame === page.mainFrame()),
      action.press('Enter'),
    ])
    await expect(page.getByRole('button', { name: /Boot Desktop \(GUI\)/ })).toBeVisible()
    expect(page.url()).toBe(original)
    await expect(meta).not.toHaveAttribute('content', id!)
    expect(site.documents).toBe(2)
  })
}

test('a transient desktop chunk failure from the boot menu unwraps FailedLoad cleanly', async ({
  page,
}) => {
  test.setTimeout(HANG_CAP)
  await using site = await switchSite(stages, 'desktop', Scenario.Gateway)
  await navigate(page, site.origin + '/?boot=menu')
  const consoleBtn = page.getByRole('button', { name: /Boot Console \(\/dev\/console\)/ })
  await expect(consoleBtn).toBeVisible()
  await Promise.all([consoleBtn.click(), site.switch()])
  const status = page.locator('#bootloader [aria-live="polite"]')
  await expect(status).toContainText('Boot failed:')
  await expect(status).not.toContainText('[object Object]')
  await expect(button(page)).toHaveCount(0)
  await expect(consoleBtn).toBeEnabled()
  expect(site.requests).toContainEqual({ method: 'HEAD', path: site.target, status: 200 })
})

test('a speculative Wafflify miss during evaluation cannot explain a network exception', async ({
  page,
}) => {
  await using site = await switchSite(stages, Target.Wafflify, Scenario.Evaluate)
  const events = await cross(page, site)
  await expect(button(page, 'Retry')).toBeVisible()
  await expect(page.getByRole('status')).toContainText('Evaluation failed')
  expect(site.required).toContain(site.network)
  expect(site.required).not.toContain(site.target)
  expect(site.requests).toContainEqual({ method: 'GET', path: site.network, status: 200 })
  expect(site.requests).toContainEqual({ method: 'GET', path: site.target, status: 404 })
  expect(events.some((event) => event.includes(site.target))).toBe(true)
  expect(site.requests.some((r) => r.method === 'HEAD')).toBe(false)
  await expect(button(page)).toHaveCount(0)
})

for (const scenario of [Scenario.Gateway, Scenario.Interrupted]) {
  test(`a retained import after a ${scenario} response keeps Retry`, async ({ page }) => {
    await using site = await switchSite(stages, 'browser', scenario)
    await cross(page, site)
    await expect(button(page, 'Retry')).toBeVisible()
    await expect(button(page)).toHaveCount(0)
    expect(site.requests).toContainEqual({ method: 'HEAD', path: site.target, status: 200 })
  })
}

async function unverified(page: Page, site: Site) {
  expect(site.requests).toContainEqual({ method: 'GET', path: site.target, status: 404 })
  expect(site.requests.some((r) => r.method === 'HEAD')).toBe(false)
  await expect(button(page)).toHaveCount(0)
}

test('an ignored speculative preload cannot offer an update', async ({ page }) => {
  // The runtime loads this only for a command run without a booted system.
  await using site = await switchSite(stages, 'run-command', Scenario.Ignore)
  await cross(page, site)
  await ready(page)
  await unverified(page, site)
})

test('an expired Worker keeps ordinary boot recovery', async ({ page }) => {
  await using site = await switchSite(stages, 'support')
  await cross(page, site)
  await expect(button(page, 'Retry')).toBeVisible()
  await unverified(page, site)
})

test('a second stale document also needs an explicit click', async ({ page }) => {
  await using site = await switchSite(stages, 'browser', Scenario.Stale)
  await cross(page, site)
  await Promise.all([page.waitForEvent('framenavigated'), button(page).click()])
  await expect(button(page)).toBeVisible()
  expect(site.documents).toBe(2)
  await accept(page)
  expect(site.documents).toBe(3)
})

test('Later keeps the shell usable and a second live miss saves the home file', async ({
  page,
}) => {
  test.setTimeout(HANG_CAP)
  await using site = await switchSite(stages, 'runtime', Scenario.Live)
  await navigate(page, site.origin + '/?shell=console#live')
  await ready(page)
  const marker = crypto.randomUUID()
  await command(page, 'echo ' + marker + ' > saved')
  await page.evaluate(() => window.dispatchEvent(new Event('first-live')))
  await site.switch()
  const later = button(page, 'Later')
  await expect(later).toBeVisible()
  await command(page, 'echo still-here', 'still-here')
  await later.click()
  await expect(later).toHaveCount(0)
  await page.evaluate(() => window.dispatchEvent(new Event('second-live')))
  await expect(later).toBeVisible()
  expect(site.documents).toBe(1)
  await accept(page, 'Save and reload')
  expect(site.documents).toBe(2)
  await command(page, 'read value < saved && echo "$value"', marker)
})

test('explicit reload leaves the same-origin opener and existing workspace tabs alone', async ({
  page,
}) => {
  test.setTimeout(HANG_CAP)
  await using site = await switchSite(stages, 'browser')
  const quiet = site.origin + '/notices/ghostty-webgpu/LICENSE.txt'
  await navigate(page, quiet)
  const popup = page.waitForEvent('popup')
  const url = site.origin + '/?shell=console'
  // Let the opener navigate the child directly. WebKit severs the relationship when
  // automation navigates an intermediate about:blank from a different policy group.
  await page.evaluate((target) => {
    document.title = 'Opener still here'
    window.open(target)
  }, url)
  const [child] = await Promise.all([popup, site.switch()])
  await expect(button(child)).toBeVisible()
  expect(await child.evaluate(() => window.opener !== null)).toBe(true)

  const leader = await page.context().newPage()
  await open(leader, url)
  const boot = await sessionState(leader)
  const waiting = await follower(leader, url)
  await mirrorReady(waiting)
  const before = site.documents
  await Promise.all([child.waitForEvent('framenavigated'), button(child).click()])
  await loaded(child)
  await expect.poll(() => phase(child)).toBe(Phase.Following)
  expect(site.documents).toBe(before + 1)
  expect(page.url()).toBe(quiet)
  expect(await page.title()).toBe('Opener still here')
  expect(await sessionState(leader)).toEqual(boot)
  expect(await phase(waiting)).toBe(Phase.Following)
  await mirrorReady(child)
  await command(child, 'echo updated', 'updated')
  await expect.poll(() => screen(waiting)).toContain('updated\n~ $')
})
