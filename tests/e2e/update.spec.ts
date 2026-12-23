import { expect, type Page } from '@playwright/test'
import { BUILD_META } from '../../scripts/preview-contract'
import { CHECKING_UPDATE, RELOAD, UPDATED } from '../../src/update/panic'
import { navigate } from './navigation'
import { command, screen } from './console'
import { Phase } from '../../src/session/state'
import {
  closeSession,
  current,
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
 * sure to be that file: when everything expired at once, another file of its loader or of the console
 * can answer first.
 */
function expectProof(site: Site, scenario: Scenario) {
  // In the console-first case the emulator is still there, which its own check says.
  const spared = scenario === Scenario.ConsoleFirst ? site.emulator : undefined
  const heads = site.requests.filter((r) => r.method === 'HEAD' && r.path !== spared)
  if (scenario === Scenario.Isolated) {
    expect(heads).toEqual([{ method: 'HEAD', path: site.target, status: 404 }])
    return heads
  }
  expect(heads).not.toEqual([])
  const required = scenario === Scenario.Expire ? site.loader.concat(site.console) : site.loader
  for (const { path, status } of heads) {
    expect(status).toBe(404)
    expect(required).toContain(path)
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
// The page asks for the system before a Worker starts. With the whole build gone by then, the Worker
// fails first, and its file proves the update instead.
const isolated: readonly string[] = ['terminal-io', 'runtime', 'boot-system'].concat(
  networkIsolated,
  bootIsolated,
)
const BOOT_WORKERS: readonly string[] = [
  'support',
  'opfs-io-worker',
  'fs-worker',
  'process-owner-worker',
  'notification-worker',
  'preview1-worker',
]
for (const name of ['index', 'desktop', 'style', 'browser'].concat(isolated)) {
  test(`an expired ${name} offers one explicit reload`, async ({ page }) => {
    const scenario = isolated.includes(name) ? Scenario.Isolated : Scenario.Expire
    await using site = await switchSite(stages, name, scenario)
    const events = await cross(page, site)
    await expect(button(page)).toBeVisible()
    await expect(page.locator('#bootloader')).toBeHidden()
    await expect(page.getByText(UPDATED, { exact: false }).first()).toBeVisible()
    await expect(page.locator('#panic')).not.toContainText('Kernel panic')
    // The console can prove the update before the target's own failure arrives.
    await expect
      .poll(() => site.requests)
      .toContainEqual({ method: 'GET', path: site.target, status: 404 })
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
    await expect.poll(() => events.some((event) => event.includes(site.target))).toBe(true)
    if (name !== 'index')
      await expect.poll(() => events.some((event) => event.includes('vite'))).toBe(true)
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

test('a system file that expired while the boot menu was open offers one explicit reload', async ({
  page,
}) => {
  // The boot menu names no files, so the import itself is the first to miss this one.
  await using site = await switchSite(stages, 'process-broker', Scenario.Isolated)
  test.setTimeout(HANG_CAP)
  await navigate(page, site.origin + '/?boot=menu')
  const boot = page.getByRole('button', { name: /Boot Console \(\/dev\/console\)/ })
  await Promise.all([boot.click(), site.switch()])
  await expect(button(page)).toBeVisible()
  await expect(button(page, 'Retry')).toHaveCount(0)
  expectProof(site, Scenario.Isolated)
})

test('an expired session offers one explicit reload when the console fails first', async ({
  page,
}) => {
  await using site = await switchSite(stages, 'browser', Scenario.ConsoleFirst)
  await cross(page, site)
  await expect(page.getByText(CHECKING_UPDATE).first()).toBeVisible()
  expect(site.requests).toContainEqual({ method: 'GET', path: site.emulator, status: 502 })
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

for (const [name, scenario] of [
  [Target.Emulator, Scenario.Isolated],
  [Target.Bridge, Scenario.Isolated],
  [Target.Renderers, Scenario.Isolated],
  [Target.Emulator, Scenario.Expire],
] as const) {
  test(`a console whose ${name} expired offers one explicit reload (${scenario})`, async ({
    page,
  }) => {
    await using site = await switchSite(stages, name, scenario)
    await cross(page, site)
    await expect(button(page)).toBeVisible()
    await expect(button(page)).toHaveCount(1)
    await expect(page.getByText(UPDATED, { exact: false }).first()).toBeVisible()
    await expect(page.getByText(CHECKING_UPDATE)).toHaveCount(0)
    await expect(page.locator('#panic')).toBeHidden()
    const heads = site.requests.filter((r) => r.method === 'HEAD')
    expect(heads).not.toEqual([])
    for (const { path, status } of heads) {
      expect(status).toBe(404)
      if (scenario === Scenario.Isolated) expect(site.targets).toContain(path)
    }
    expect(site.documents).toBe(1)
    await accept(page)
    expect(site.documents).toBe(2)
  })
}

async function expectConsolePanic(page: Page, site: Site) {
  const panic = page.locator('#panic')
  await expect(panic).toContainText('Kernel panic')
  await expect(panic).toContainText(site.target)
  await expect(button(page)).toHaveCount(0)
}

for (const scenario of [Scenario.Gateway, Scenario.Interrupted]) {
  test(`a retained emulator after a ${scenario} response keeps the panic`, async ({ page }) => {
    await using site = await switchSite(stages, Target.Emulator, scenario)
    await cross(page, site)
    await expectConsolePanic(page, site)
    expect(site.requests).toContainEqual({ method: 'HEAD', path: site.target, status: 200 })
    expect(site.documents).toBe(1)
  })
}

test('an offline console keeps the panic and opens once the network is back', async ({ page }) => {
  await using site = await switchSite(stages, Target.Emulator, Scenario.Retain)
  const emulator = '**' + site.target
  const refused: string[] = []
  await page.route(emulator, (route) => {
    refused.push(route.request().method())
    return route.abort('internetdisconnected')
  })
  test.setTimeout(HANG_CAP)
  await navigate(page, site.origin + '/?shell=console')
  await expectConsolePanic(page, site)
  // The console asks for the emulator, and then comes one check. On a busy machine the console can be
  // first, and the page then does not ask ahead of it.
  const requests = ['GET', 'HEAD']
  expect([requests, ['GET'].concat(requests)]).toContainEqual(refused)
  await page.unroute(emulator)
  await Promise.all([page.keyboard.press('Enter'), site.switch()])
  await ready(page)
  await expect(button(page)).toHaveCount(0)
  expect(site.documents).toBe(1)
})

for (const [name, failure] of [
  [Target.Emulator, 'Kernel panic'],
  ['browser', 'Retry'],
  ['runtime', 'Retry'],
  ['index', 'Retry'],
] as const) {
  test(`a slow check of ${name} replaces the failure with one reload`, async ({ page }) => {
    await using site = await switchSite(stages, name, Scenario.SlowCheck)
    await cross(page, site)
    await expect(page.getByText(failure).first()).toBeVisible()
    await expect(button(page)).toHaveCount(0)
    site.answer()
    await expect(button(page)).toBeVisible()
    await expect(button(page)).toHaveCount(1)
    await expect(page.getByText(failure)).toHaveCount(0)
    expectProof(site, Scenario.Isolated)
    expect(site.documents).toBe(1)
    await accept(page)
    expect(site.documents).toBe(2)
  })
}

test('a reload that replaces a focused Retry of the entry keeps the focus', async ({ page }) => {
  await using site = await switchSite(stages, 'index', Scenario.SlowCheck)
  await cross(page, site)
  await button(page, 'Retry').focus()
  site.answer()
  await expect(button(page)).toBeFocused()
  await Promise.all([page.waitForEvent('framenavigated'), page.keyboard.press('Enter')])
  await ready(page)
  expect(site.documents).toBe(2)
})

test('Retry of the entry ends its check while the page loads again', async ({ page }) => {
  await using site = await switchSite(stages, 'index', Scenario.SlowCheck)
  const checking = page.waitForRequest((request) => request.method() === 'HEAD')
  await cross(page, site)
  const check = await checking
  const loading = Promise.withResolvers<void>()
  await page.route(page.url().split('#')[0]!, async (route) => {
    await loading.promise
    await route.continue()
  })
  await button(page, 'Retry').click({ noWaitAfter: true })
  // Nothing can be read from the page now, but an answer reaches it only if the request is open.
  site.answer()
  expect(await check.response()).toBeNull()
  loading.resolve()
  await ready(page)
  expect(site.documents).toBe(2)
})

test('a slow check of the session outlives a console that fails for another reason', async ({
  page,
}) => {
  await using site = await switchSite(stages, 'browser', Scenario.SlowSession)
  await cross(page, site)
  const panic = page.locator('#panic')
  await expect(panic).toContainText('Kernel panic')
  await expect(panic).toContainText(site.emulator)
  await expect(button(page)).toHaveCount(0)
  expect(site.requests).toContainEqual({ method: 'GET', path: site.emulator, status: 502 })
  expect(site.requests).toContainEqual({ method: 'HEAD', path: site.emulator, status: 200 })
  expect(site.requests).toContainEqual({ method: 'GET', path: site.target, status: 404 })
  site.answer()
  await expect(button(page)).toBeVisible()
  await expect(button(page)).toHaveCount(1)
  await expect(panic).not.toContainText('Kernel panic')
  expect(site.requests).toContainEqual({ method: 'HEAD', path: site.target, status: 404 })
  expect(site.documents).toBe(1)
  await accept(page)
})

for (const key of ['F2', 'Enter']) {
  test(`${key} on the panic cancels a slow check`, async ({ page }) => {
    await using site = await switchSite(stages, Target.Emulator, Scenario.SlowCheck)
    const checking = page.waitForRequest((request) => request.method() === 'HEAD')
    await cross(page, site)
    const check = await checking
    expect(new URL(check.url()).pathname).toBe(site.target)
    await expectConsolePanic(page, site)
    const menu = page.getByRole('button', { name: /Boot Console \(\/dev\/console\)/ })
    const moved =
      key === 'F2'
        ? expect(menu).toBeVisible()
        : page.waitForRequest('**' + site.target, { timeout: HANG_CAP })
    await page.keyboard.press(key)
    await moved
    // An answer reaches the page only if the request is still open.
    site.answer()
    expect(await check.response()).toBeNull()
    if (key !== 'F2') return
    await expect(page.locator('#panic')).toBeHidden()
    await expect(button(page)).toHaveCount(0)
  })
}

test('an emulator that answers 502 and is then gone offers one explicit reload', async ({
  page,
}) => {
  await using site = await switchSite(stages, Target.Emulator, Scenario.GatewayExpired)
  await cross(page, site)
  await expect(button(page)).toBeVisible()
  expect(site.requests).toContainEqual({ method: 'GET', path: site.target, status: 502 })
  expect(site.requests).toContainEqual({ method: 'HEAD', path: site.target, status: 404 })
  await expect(page.locator('#panic')).toBeHidden()
})

test('an emulator that arrived broken keeps its compile error', async ({ page }) => {
  await using site = await switchSite(stages, Target.Emulator, Scenario.Corrupt)
  await cross(page, site)
  const panic = page.locator('#panic')
  await expect(panic).toContainText('Kernel panic')
  await expect(panic).not.toContainText('Could not load')
  await expect(button(page)).toHaveCount(0)
  expect(site.requests).toContainEqual({ method: 'GET', path: site.target, status: 200 })
  expect(site.requests.some((r) => r.method === 'HEAD' && r.path === site.target)).toBe(false)
})

test('the bridge proves the update when the check of the emulator fails', async ({ page }) => {
  await using site = await switchSite(stages, Target.Wasm, Scenario.Isolated)
  const bridge = site.targets.find((path) => path !== site.emulator)
  await page.route('**' + site.emulator, (route) =>
    route.request().method() === 'HEAD' ? route.fulfill({ status: 502 }) : route.continue(),
  )
  // The emulator fails first, and its check finds no update.
  const checked = page.waitForResponse((response) => response.request().method() === 'HEAD')
  await page.route('**' + bridge, async (route) => {
    if (route.request().method() !== 'HEAD') await checked
    await route.continue()
  })
  await cross(page, site)
  await expect(button(page)).toBeVisible()
  const heads = site.requests.filter((r) => r.method === 'HEAD')
  expect(heads).toEqual([{ method: 'HEAD', path: bridge!, status: 404 }])
})

test('the console opens from Wasm files that the server gives no Wasm type', async ({ page }) => {
  await using site = await switchSite(stages, Target.Emulator, Scenario.Retain)
  const served: string[] = []
  await page.route(/\/(?:ghostty-vt|bridge)-[\w-]+\.wasm$/, async (route) => {
    const response = await route.fetch()
    served.push(new URL(route.request().url()).pathname)
    const headers = { ...response.headers(), 'content-type': 'application/octet-stream' }
    await route.fulfill({ response, headers })
  })
  await cross(page, site)
  await ready(page)
  expect(served).toHaveLength(2)
  expect(new Set(served).size).toBe(2)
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

for (const scenario of [Scenario.Gateway, Scenario.Interrupted]) {
  test(`an entry after a ${scenario} response offers Retry`, async ({ page }) => {
    await using site = await switchSite(stages, 'index', scenario)
    await cross(page, site)
    await expect(button(page, 'Retry')).toBeVisible()
    await expect(page.locator('#bootloader')).toBeHidden()
    await expect(button(page)).toHaveCount(0)
    expect(site.requests).toContainEqual({ method: 'HEAD', path: site.target, status: 200 })
    expect(site.documents).toBe(1)
    await accept(page, 'Retry')
    expect(site.documents).toBe(2)
  })
}

test('an entry without a connection offers Retry', async ({ page }) => {
  const entry = '**/assets/index-*.js'
  await page.route(entry, (route) => route.abort('internetdisconnected'))
  await navigate(page, '/?shell=console')
  await expect(button(page, 'Retry')).toBeVisible()
  await page.unroute(entry)
  await button(page, 'Retry').click()
  await ready(page)
  await expect(page.locator('#panic')).toBeHidden()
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

test('a speculative miss during evaluation cannot explain a network exception', async ({
  page,
}) => {
  // No start names this file, so the first request for it comes from the code that throws.
  await using site = await switchSite(stages, 'run-command', Scenario.Evaluate)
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

test('a required file that failed and then loaded cannot explain an exception', async ({
  page,
}) => {
  await using site = await switchSite(stages, 'style', Scenario.Recovered)
  const events = await cross(page, site)
  await expect(page.locator('#panic')).toContainText('Evaluation failed')
  // A check would start in the same step as this event, before the panic is there.
  expect(events.some((event) => event.includes('Evaluation failed'))).toBe(true)
  expect(events).toContain(`update-test link ${site.origin}${site.target}`)
  await expect(page.locator('#panic')).not.toContainText(CHECKING_UPDATE)
  expect(site.requests.some((r) => r.method === 'HEAD')).toBe(false)
  await expect(button(page)).toHaveCount(0)
  expect(site.documents).toBe(1)
})

test('a required file that loaded and is missing later offers one explicit reload', async ({
  page,
}) => {
  await using site = await switchSite(stages, 'style', Scenario.LostAgain)
  const events = await cross(page, site)
  await expect(button(page)).toBeVisible()
  expect(events).toContain(`update-test link ${site.origin}${site.target}`)
  expectProof(site, Scenario.Isolated)
  expect(site.documents).toBe(1)
  await accept(page)
  expect(site.documents).toBe(2)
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

const PANIC = 'Kernel panic: init exited'
/** What the page says without each Worker. Init cannot run without two of them, so it exits. */
const WITHOUT: Readonly<Record<string, string | RegExp>> = {
  support: 'The module worker could not start.',
  'opfs-io-worker': 'Waffle OS storage failed. OPFS worker lost before open.',
  'fs-worker': 'Waffle OS storage stopped working. VFS Kernel Worker crashed.',
  // Which of the two it says depends on how far the boot got.
  'process-owner-worker': /host tty request was not sent|Process broker is disposed/,
  'notification-worker': PANIC,
  'preview1-worker': PANIC,
}
/** The failure keeps its message and its own action, with nothing else but the menu. */
async function expectFailure(page: Page, message: string | RegExp) {
  const label = message === PANIC ? 'Reboot' : 'Retry'
  await expect(page.getByRole('alertdialog')).toContainText(message)
  await expect(button(page, label)).toBeEnabled()
}

for (const name of BOOT_WORKERS) {
  const message = WITHOUT[name]!
  test(`an expired ${name} adds a reload to the failure`, async ({ page }) => {
    await using site = await switchSite(stages, name, Scenario.Isolated)
    await cross(page, site)
    await expect(button(page)).toHaveCount(1)
    await expectFailure(page, message)
    await expect(page.getByRole('alertdialog')).toContainText(UPDATED)
    expect(site.requests).toContainEqual({ method: 'GET', path: site.target, status: 404 })
    expect(site.requests).toContainEqual({ method: 'HEAD', path: site.target, status: 404 })
    expect(site.documents).toBe(1)
    await accept(page)
    expect(site.documents).toBe(2)
  })

  test(`a retained ${name} after a 502 response adds nothing to the failure`, async ({ page }) => {
    await using site = await switchSite(stages, name, Scenario.Gateway)
    await cross(page, site)
    await expect
      .poll(() => site.requests)
      .toContainEqual({ method: 'HEAD', path: site.target, status: 200 })
    await expectFailure(page, message)
    await expect(button(page)).toHaveCount(0)
    expect(site.requests).toContainEqual({ method: 'GET', path: site.target, status: 502 })
    expect(site.documents).toBe(1)
  })
}

for (const name of ['support', 'notification-worker']) {
  test(`an expired ${name} adds a reload in Desktop mode`, async ({ page }) => {
    await using site = await switchSite(stages, name, Scenario.Isolated)
    await cross(page, site, '/?shell=desktop')
    await expect(button(page)).toHaveCount(1)
    await expectFailure(page, WITHOUT[name]!)
    await Promise.all([page.waitForEvent('framenavigated'), button(page).click()])
    await expect.poll(() => phase(page)).toBe(Phase.Ready)
    expect(site.documents).toBe(2)
  })
}

test('Retry still opens the cached version without a connection after the proof', async ({
  page,
}) => {
  test.setTimeout(HANG_CAP)
  await using site = await switchSite(stages, 'preview1-worker', Scenario.Cached)
  await open(page, site.origin + '/')
  await closeSession(page)
  await site.switch()
  const session = await current(page)
  await session.evaluate(({ platform }) => {
    const { probeRuntimeSupport } = platform
    platform.probeRuntimeSupport = async () => {
      platform.probeRuntimeSupport = probeRuntimeSupport
      return { ...(await probeRuntimeSupport()), sharedArrayBuffer: false }
    }
  })
  await button(page, 'Boot').click()
  await expect(button(page)).toHaveCount(1)
  await expectFailure(page, 'SharedArrayBuffer is unavailable across threads.')
  await site[Symbol.asyncDispose]()
  await button(page, 'Retry').click()
  await ready(page)
  expect(site.documents).toBe(1)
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
