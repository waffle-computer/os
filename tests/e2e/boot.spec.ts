import { readdirSync } from 'node:fs'
import { expect, type BrowserContext, type Page, type Route } from '@playwright/test'
import { ShellMode } from '../../src/wm'
import { NOTICE } from '../../src/ui/recovery'
import { command, runShellCapture, shellPid, submit } from './console'
import { navigate } from './navigation'
import {
  BOOT_TIMEOUT_MS,
  closeSession,
  confirmBar,
  current,
  halted,
  open,
  ready,
  screen,
  shellUrl,
  test,
  TOTAL_PROGRAMS,
  watchDownload,
  WorkspaceProfile,
} from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })

const HTTP_NOT_FOUND = 404
const HTTP_UNAVAILABLE = 503

/**
 * Boot the next runtime through the session's runtime factory with a filesystem whose first flush
 * fails; every later flush reaches the disk. The runtime and its filesystem are frozen, so the
 * failure goes in through a proxy around the runtime the factory returns.
 */
async function failNextRuntimeFlushOnce(session: Awaited<ReturnType<typeof current>>) {
  await session.evaluate((s) => {
    const { platform } = s
    type Runtime = ReturnType<typeof platform.createRuntime>
    type Flush = Runtime['filesystem']['flush']
    let failOnce = true
    const failFirst =
      (flush: Flush): Flush =>
      async (path) => {
        if (!failOnce) return flush(path)
        failOnce = false
        throw new Error('injected flush failure')
      }
    const forward = <T extends object>(target: T, prop: PropertyKey): unknown => {
      const value: unknown = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    }
    const wrapRuntime = (runtime: Runtime): Runtime => {
      const { filesystem } = runtime
      const flush = failFirst((path) => filesystem.flush(path))
      const failing = new Proxy({} as typeof filesystem, {
        get: (_target, prop) => (prop === 'flush' ? flush : forward(filesystem, prop)),
        set: (_target, prop, value) => Reflect.set(filesystem, prop, value),
      })
      return new Proxy({} as Runtime, {
        get: (_target, prop) => (prop === 'filesystem' ? failing : forward(runtime, prop)),
      })
    }
    const create = platform.createRuntime
    platform.createRuntime = (options) => {
      platform.createRuntime = create
      return wrapRuntime(create(options))
    }
  })
}

test('cold boot starts real PID 1 /sbin/init -> /bin/bash with zero synthetic TS boot lines', async ({
  page,
}) => {
  test.setTimeout(180_000)
  await open(page, '/')
  await expect(page.locator('header, nav, dialog')).toHaveCount(0)
  const { width, height } = page.viewportSize()!
  await expect(page.locator('#keys')).toBeHidden()
  expect(await page.locator('#terminal').boundingBox()).toEqual({ x: 0, y: 0, width, height })

  const log = await screen(page)
  expect(log).toMatch(/waffle init: kernel .+ \(\d+ cpu, up [\d.]+s\)/)
  expect(log).toContain('Waffle OS (wasm32-wasi)')
  expect(log).not.toContain('[  OK  ]')
  expect(log).not.toMatch(/^[▀▄█]{10,12}/m)

  // Verify PID 1 in /proc/1/status, PID 1 SIGKILL immunity, and orphan reparenting + reaping.
  const proc1 = await runShellCapture(page, 'cat /proc/1/status')
  expect(proc1.code).toBe(0)
  expect(proc1.stdout).toMatch(/^Pid:\s+1$/m)
  expect(proc1.stdout).toMatch(/^PPid:\s+0$/m)

  const immune = await runShellCapture(page, 'kill -9 1; echo ALIVE')
  expect(immune.code).toBe(0)
  expect(immune.stdout).toContain('ALIVE')

  const session = await current(page)
  await expect
    .poll(() => session.evaluate((s) => s.status()), { timeout: 120_000 })
    .toMatchObject({ installed: TOTAL_PROGRAMS, total: TOTAL_PROGRAMS, pending: 0, failed: 0 })

  // Verify orphan reparenting to PID 1 and reaping with zero zombies.
  const orphan = await runShellCapture(
    page,
    `bash -c '( ( sleep 0.2; exec grep "^PPid:" /proc/self/status > /tmp/orphan-ppid ) & echo $! > /tmp/orphan-pid; exit 0 )'; pid=$(cat /tmp/orphan-pid); i=0; while [ $i -lt 100 ]; do [ -s /tmp/orphan-ppid ] && [ ! -d "/proc/$pid" ] && break; sleep 0.05; i=$((i+1)); done; cat /tmp/orphan-ppid; test ! -d "/proc/$pid" && echo REAPED`,
  )
  expect(orphan.code).toBe(0)
  expect(orphan.stdout).toMatch(/^PPid:\s+1$/m)
  expect(orphan.stdout).toContain('REAPED')

  const requests: string[] = []
  page.on('request', (request) => {
    if (/\.wasm$|python-stdlib/.test(request.url())) requests.push(request.url())
  })
  await command(page, 'ls')
  await command(page, "python3 -c 'print(6 * 7)'", '42')
  expect(requests).toEqual([])

  // Verify hostctl status, pipeline composition, save, and sync.
  const statusOut = await runShellCapture(page, 'status | grep OPFS')
  expect(statusOut.code).toBe(0)
  expect(statusOut.stdout.trim()).toBe('/home/user on OPFS')

  await submit(page, 'status')
  await expect
    .poll(() => screen(page))
    .toMatch(
      new RegExp(
        `/home/user on OPFS\\nStorage: \\d+ bytes used, \\d+ bytes quota\\nPersisted: (true|false|unknown)\\nPrograms: ${TOTAL_PROGRAMS}/${TOTAL_PROGRAMS} installed, 0 pending, 0 failed\\nImage: [a-f0-9]{64}\\nTerminal: \\d+x\\d+\\n~ \\$$`,
      ),
    )

  await command(page, 'save', 'Synced /home/user to OPFS')
  await command(page, 'sync')

  // Verify filesystem flush failure sets visible saveError and retry clears it during live shell.
  await failNextRuntimeFlushOnce(session)
  await closeSession(page)
  await confirmBar(page, 'halted').locator('[data-action="boot"]').click()
  await ready(page)
  const saveFail = await runShellCapture(page, 'save')
  expect(saveFail.code).toBe(1)
  expect(saveFail.stderr).toContain('injected flush failure')
  expect(await session.evaluate((s) => s.state.saveError)).toContain('injected flush failure')
  await expect.poll(() => screen(page)).toContain('injected flush failure')
  const saveRetry = await runShellCapture(page, 'save')
  expect(saveRetry.code).toBe(0)
  expect(saveRetry.stdout).toContain('Synced /home/user to OPFS')
  expect(await session.evaluate((s) => s.state.saveError)).toBeUndefined()
})

async function hold(page: Page, pattern: string) {
  const release = Promise.withResolvers<void>()
  const requests: string[] = []
  await page.route(pattern, async (route) => {
    requests.push(route.request().url())
    await release.promise
    await route.continue()
  })
  return { requests, release: release.resolve }
}

test('cold-boot lazy materialization: bash runs builtins while ls is held, Ctrl-C cancels wait, release succeeds', async ({
  page,
}) => {
  test.setTimeout(180_000)
  const { requests, release } = await hold(page, '**/ls.wasm')
  try {
    await open(page, '/')
    await expect.poll(() => requests.length).toBe(1)
    await command(page, 'pwd', '/home/user')
    await command(page, 'echo here', 'here')

    const download = await watchDownload(page, 'ls', await shellPid(page))
    await submit(page, 'ls')
    await expect.poll(() => screen(page)).toMatch(/~ \$ ls$/)
    await download.interrupt()
    await command(page, 'pwd', '/home/user')

    // A second invocation joins the same background download.
    await submit(page, 'ls')
    await expect.poll(download.waiting).toBe(1)
  } finally {
    release()
  }
  await expect.poll(() => screen(page), { timeout: 120_000 }).toMatch(/~ \$ ls\n~ \$$/)
  expect(requests).toHaveLength(1)
  await closeSession(page)
})

test('reload and shutdown work with the Python archive held', async ({ page }) => {
  test.setTimeout(180_000)
  const { requests, release } = await hold(page, '**/python-stdlib.tgz')
  try {
    await open(page, '/')
    await expect.poll(() => requests.length).toBe(1)
    const owner = await current(page)
    const installed = await owner.evaluate((s) =>
      s
        .listPrograms()
        .filter((unit) => unit.state.kind === 'installed')
        .map((unit) => unit.name),
    )
    expect(installed.length).toBeGreaterThanOrEqual(4)
    await page.reload()
    await ready(page)
    const next = await current(page)
    const resumed = await next.evaluate((s) =>
      s
        .listPrograms()
        .filter((unit) => unit.state.kind === 'installed')
        .map((unit) => unit.name),
    )
    expect(resumed).toEqual(expect.arrayContaining(installed))
    await expect.poll(() => requests.length).toBe(2)
    await closeSession(page)
  } finally {
    release()
  }
})

async function installsSettle(
  page: Page,
  unavailable: () => boolean,
  expected: Record<string, number>,
) {
  await page.route('**/jq.wasm', (route) =>
    unavailable() ? route.fulfill({ status: HTTP_UNAVAILABLE }) : route.continue(),
  )
  await open(page, '/')
  const session = await current(page)
  await expect
    .poll(() => session.evaluate((s) => s.status()), { timeout: 120_000 })
    .toMatchObject(expected)
}

test('a failed install still boots and pkg install retries it', async ({ page }) => {
  test.setTimeout(180_000)
  let unavailable = true
  await installsSettle(page, () => unavailable, {
    installed: TOTAL_PROGRAMS - 1,
    total: TOTAL_PROGRAMS,
    pending: 0,
    failed: 1,
  })
  const session = await current(page)
  const programs = await session.evaluate((s) => s.listPrograms())
  expect(programs.find(({ name }) => name === 'jq')?.state).toEqual({
    kind: 'failed',
    reason: expect.stringContaining(`Download failed (${HTTP_UNAVAILABLE})`),
  })
  unavailable = false
  await command(page, 'pkg install jq', 'jq ready')
  await command(page, 'jq -n 42', '42')
})

test('a transient server error is retried without failing the install', async ({ page }) => {
  test.setTimeout(180_000)
  let requests = 0
  await installsSettle(page, () => ++requests === 1, {
    installed: TOTAL_PROGRAMS,
    pending: 0,
    failed: 0,
  })
  expect(requests).toBe(2)
})

test('a stalled boot download is retried and the session boots', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'The retry is engine-independent session code.')
  test.setTimeout(180_000)
  const attempts: Route[] = []
  await page.route('**/init.wasm', (route) => {
    attempts.push(route)
    if (attempts.length > 1) return route.continue()
  })
  try {
    await open(page, '/')
    expect(attempts).toHaveLength(2)
    expect(attempts[0]!.request().failure()).not.toBeNull()
    await command(page, 'echo booted', 'booted')
  } finally {
    // Settle only the held request. The per-test context owns the route registration.
    await attempts[0]?.continue()
  }
})

test.describe('warm power transitions', () => {
  test.use({ workspaceProfile: WorkspaceProfile.Warm })

  test('reboot, poweroff, halt, and piped reset confirmation guards work end-to-end', async ({
    page,
  }) => {
    test.setTimeout(180_000)
    await open(page)
    await command(page, 'touch saved')

    // Piped stdin (`echo y | reset`) and pressing global Enter MUST NOT confirm host reset!
    await submit(page, 'echo y | reset')
    const resetBar = confirmBar(page, 'reset-home')
    await expect(resetBar).toBeVisible()
    await page.keyboard.press('Enter')
    await expect(resetBar).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(resetBar).toBeHidden()
    await expect.poll(() => screen(page)).toMatch(/~ \$$/)
    await command(page, 'ls', 'saved')

    // Reboot clears screen, reboots PID 1 in place, and preserves OPFS files.
    await submit(page, 'reboot')
    await expect.poll(() => screen(page)).not.toContain('touch saved')
    await ready(page)
    await command(page, 'ls', 'saved')

    // Halt enters CPU-stopped halted state and boots again via [Boot] button or Enter.
    await submit(page, 'halt')
    await halted(page)
    await expect(confirmBar(page, 'halted')).toContainText('System halted (CPU stopped).')
    await confirmBar(page, 'halted').locator('[data-action="boot"]').click()
    await ready(page)
    await command(page, 'ls', 'saved')

    // Poweroff enters halted state and boots again on Enter.
    await submit(page, 'poweroff')
    await halted(page)
    await page.keyboard.press('Enter')
    await ready(page)
    await command(page, 'ls', 'saved')
  })
})

test('Vite preview revalidates the shell and caches hashed payloads', async ({ request }) => {
  const missing = await request.get('/assets/does-not-exist.js')
  expect(missing.status()).toBe(404)
  expect(missing.headers()['cache-control'] ?? '').not.toContain('immutable')
  const index = await request.get('/')
  expect(index.headers()['cache-control']).toBe('no-cache')
  const asset = readdirSync('dist/assets').find((file) => /^ghostty-vt-.*\.wasm$/.test(file))!
  const response = await request.get('/assets/' + asset)
  expect(response.status()).toBe(200)
  expect(response.headers()['cache-control']).toBe('public, max-age=31536000, immutable')
})

const DownloadAnswer = { Real: 'real', Drop: 'drop', Missing: 'missing' } as const
type DownloadAnswer = (typeof DownloadAnswer)[keyof typeof DownloadAnswer]

/** Answers the download that the first fork of every boot needs. */
async function routeForkDownload(context: BrowserContext) {
  const download = {
    /** Taken by one request each. */
    next: [] as DownloadAnswer[],
    /** For every request after those. */
    answer: DownloadAnswer.Real as DownloadAnswer,
    failed: 0,
    /** Requests wait for this before they get their answer. */
    held: Promise.resolve(),
  }
  // Chromium cannot start intercepting while the guest's Workers run, so route before the boot.
  await context.route('**/wafflify-*.wasm', async (route) => {
    await download.held
    const answer = download.next.shift() ?? download.answer
    if (answer === DownloadAnswer.Real) return route.continue()
    download.failed++
    if (answer === DownloadAnswer.Missing) return route.fulfill({ status: HTTP_NOT_FOUND })
    return route.abort()
  })
  return download
}

/** Counts how often the bar goes from anything else to a notice. */
async function countNotices(page: Page): Promise<() => Promise<number>> {
  await page.addInitScript((id) => {
    let shown = false
    const count = () => {
      const now = document.querySelector(`[data-confirm-id="${id}"]`) !== null
      if (now && !shown) performance.mark(`shown-${id}`)
      shown = now
    }
    new MutationObserver(count).observe(document, {
      subtree: true,
      childList: true,
      attributeFilter: ['data-confirm-id'],
    })
  }, NOTICE)
  return () => page.evaluate((id) => performance.getEntriesByName(`shown-${id}`).length, NOTICE)
}

const CONNECTION_ADVICE = 'The shell could not start. Check your connection and try again.'
const RELOAD_ADVICE =
  'The shell could not start. The site did not send a file it needs. Reload the page.'
const NEW_TERMINAL = 'Alt+Shift+Enter'

test('a shell whose runtime download fails says so, and Retry starts it with the files kept', async ({
  context,
  page,
}) => {
  test.setTimeout(180_000)
  const download = await routeForkDownload(context)
  await open(page, '/')
  await command(page, 'echo kept > note && sync && echo saved', 'saved')
  download.answer = DownloadAnswer.Drop
  await page.reload()
  const banner = page.getByRole('alertdialog')
  await expect(banner.locator('.wos-confirm-title')).toHaveText(CONNECTION_ADVICE, {
    timeout: BOOT_TIMEOUT_MS,
  })
  // The runtime asks once more by itself.
  expect(download.failed).toBe(2)
  download.answer = DownloadAnswer.Real
  await banner.getByRole('button', { name: 'Retry', exact: true }).click()
  await ready(page)
  await command(page, 'cat note', 'kept')
})

test('one dropped runtime download delays the shell and nothing else', async ({
  context,
  page,
}) => {
  test.setTimeout(180_000)
  const download = await routeForkDownload(context)
  download.next = [DownloadAnswer.Drop]
  await open(page, '/')
  expect(download.failed).toBe(1)
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  expect(await screen(page)).not.toContain('could not start')
  await command(page, 'echo healed', 'healed')
})

test('a runtime download the site refuses asks for a reload once per try', async ({
  context,
  page,
}) => {
  test.setTimeout(180_000)
  const download = await routeForkDownload(context)
  const notices = await countNotices(page)
  const hold = Promise.withResolvers<void>()
  download.held = hold.promise
  download.answer = DownloadAnswer.Missing
  await navigate(page, shellUrl('/', ShellMode.Desktop))
  const windows = page.locator('.wos-win')
  await expect(windows).toHaveCount(1, { timeout: BOOT_TIMEOUT_MS })
  await page.keyboard.press(NEW_TERMINAL)
  await expect(windows).toHaveCount(2)
  hold.resolve()

  const title = confirmBar(page, NOTICE).locator('.wos-confirm-title')
  await expect(title).toHaveText(RELOAD_ADVICE)
  await expect(windows).toHaveCount(0)
  await expect(page.locator('#console')).toBeVisible()
  // The console shows that its shell is missing. Only the bar says what to do.
  await expect.poll(() => screen(page)).toContain('The shell could not start.')
  expect(await screen(page)).not.toContain('Reload the page')
  expect(await notices()).toBe(1)

  await page.keyboard.press(NEW_TERMINAL)
  await expect.poll(notices).toBe(2)
  await expect(title).toHaveText(RELOAD_ADVICE)
  await expect(windows).toHaveCount(0)

  download.answer = DownloadAnswer.Real
  await page.reload()
  await ready(page)
  await command(page, 'echo back', 'back')
})

test('the advice about a refused download needs no terminal window', async ({ context, page }) => {
  test.setTimeout(180_000)
  const download = await routeForkDownload(context)
  const notices = await countNotices(page)
  const hold = Promise.withResolvers<void>()
  download.held = hold.promise
  download.answer = DownloadAnswer.Missing
  await navigate(page, shellUrl('/', ShellMode.Desktop))
  const windows = page.locator('.wos-win')
  await expect(windows).toHaveCount(1, { timeout: BOOT_TIMEOUT_MS })
  await windows.locator('.wos-win-close').click()
  await expect(windows).toHaveCount(0)
  hold.resolve()
  await expect(confirmBar(page, NOTICE).locator('.wos-confirm-title')).toHaveText(RELOAD_ADVICE)
  expect(await notices()).toBe(1)
})

test('the advice goes away when the next shell gets its download', async ({ context, page }) => {
  test.setTimeout(180_000)
  const download = await routeForkDownload(context)
  const notices = await countNotices(page)
  download.next = [DownloadAnswer.Missing]
  await open(page, '/', ShellMode.Desktop)
  expect(download.failed).toBe(1)
  await expect.poll(notices).toBe(1)
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await command(page, 'echo healed', 'healed')
})
