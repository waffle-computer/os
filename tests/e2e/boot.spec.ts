import { expect, type Page } from '@playwright/test'
import { command, submit } from './console'
import { closeSession, current, halted, open, ready, screen, test } from './workspace'

test('boot prints four timed steps and warming finishes without disturbing the prompt', async ({
  page,
}) => {
  test.setTimeout(180_000)
  await open(page, '/')
  await expect(page.locator('header, nav, dialog')).toHaveCount(0)
  const { width, height } = page.viewportSize()!
  await expect(page.locator('#keys')).toBeHidden()
  expect(await page.locator('#terminal').boundingBox()).toEqual({ x: 0, y: 0, width, height })
  const log = await screen(page)
  expect(log).toContain('Waffle OS · POSIX on WebAssembly\n\n')
  expect(log).toContain('[  OK  ] Checked browser features')
  expect(log).toMatch(/\[  OK  \] Mounted OPFS workspace \/home\/user \(\d+\.\d MiB used\)/)
  expect(log).toContain('[  OK  ] Mounted tmpfs on /bin, /usr, /Lib, /cross-build')
  expect(log).toContain('[  OK  ] Registered 40 system programs')
  expect(log.match(/^\[  OK  \].+ \(\d+(?: ms|\.\d{2} s)\)$/gm)).toHaveLength(4)
  expect(log.match(/^ ?[▀▄█]{10,12}/gm)).toHaveLength(5)
  expect(log).toMatch(/Booted in \d+\.\d{2} s on \d+ CPUs/)
  expect(log).toContain('Source  github.com/waffle-computer/os')
  expect(log).toContain('Help    type help, pkg list, status, or reset')
  expect(log).toContain('\n\nWelcome to Waffle OS (wasm32-wasi)\n~ $')
  const session = await current(page)
  await expect
    .poll(() => session.evaluate((s) => s.status()), { timeout: 120_000 })
    .toMatchObject({ loaded: 40, total: 40, preloading: false, preloadFailures: 0 })
  expect(await screen(page)).toBe(log)
  const requests: string[] = []
  page.on('request', (request) => {
    if (/\.wasm$|python-stdlib|python-blobs/.test(request.url())) requests.push(request.url())
  })
  await command(page, 'ls')
  await command(page, "python3 -c 'print(6 * 7)'", '42')
  expect(requests).toEqual([])
  await submit(page, 'status')
  await expect
    .poll(() => screen(page))
    .toMatch(
      /\/home\/user on OPFS\nStorage: \d+ bytes used, \d+ bytes quota\nPersisted: (true|false|unknown)\nPrograms: 40\/40 loaded\nTerminal: \d+x\d+\n~ \$$/,
    )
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

test('pwd and echo work while ls is held, then ls joins its one download', async ({ page }) => {
  const { requests, release } = await hold(page, '**/assets/ls-*.wasm')
  try {
    await open(page, '/')
    await expect.poll(() => requests.length).toBe(1)
    await command(page, 'pwd', '/home/user')
    await command(page, 'echo here', 'here')
    await submit(page, 'status')
    await expect
      .poll(() => screen(page))
      .toMatch(/Programs: \d+\/40 loaded \(warming in background\)\nTerminal: \d+x\d+\n~ \$$/)
    const session = await current(page)
    await submit(page, 'ls')
    await expect.poll(() => session.evaluate((s) => s.attached)).toBe(true)
  } finally {
    release()
  }
  await expect.poll(() => screen(page)).toMatch(/~ \$ ls\n~ \$$/)
  expect(requests).toHaveLength(1)
  await closeSession(page)
})

test('reload and shutdown work with the Python interpreter and manifest held', async ({ page }) => {
  const { requests, release } = await hold(page, '**/{assets/python-*.wasm,python-stdlib.json}')
  try {
    await open(page, '/')
    await expect.poll(() => requests.length).toBe(2)
    await page.reload()
    await ready(page)
    await expect.poll(() => requests.length).toBe(4)
    await closeSession(page)
  } finally {
    release()
  }
})

test('preload=0 leaves programs on demand', async ({ page }) => {
  await open(page, '/?preload=0')
  const session = await current(page)
  expect(await session.evaluate((s) => s.status())).toMatchObject({
    loaded: 0,
    total: 40,
    preloading: false,
  })
  await command(page, 'echo lazy', 'lazy')
  expect(await session.evaluate((s) => s.status())).toMatchObject({ loaded: 1, preloading: false })
})

test('a failed preload still boots and pkg install retries it', async ({ page }) => {
  test.setTimeout(180_000)
  await page.route('**/assets/jq-*.wasm', (route) => route.fulfill({ status: 503 }), { times: 1 })
  await open(page, '/')
  const session = await current(page)
  await expect
    .poll(() => session.evaluate((s) => s.status()), { timeout: 120_000 })
    .toMatchObject({ loaded: 39, total: 40, preloading: false, preloadFailures: 1 })
  expect(await screen(page)).not.toContain('[ WARN ]')
  await command(page, 'pkg install jq', 'jq ready')
  await command(page, 'jq -n 42', '42')
})

test('reboot clears the screen and exit and poweroff wait for Enter after sync', async ({
  page,
}) => {
  await open(page)
  await command(page, 'touch saved')
  await submit(page, 'reboot')
  await expect.poll(() => screen(page)).not.toContain('touch saved')
  await ready(page)
  await command(page, 'ls', 'saved')
  await closeSession(page)
  expect(await screen(page)).toContain('[  OK  ] Synced /home/user to OPFS')
  await page.keyboard.press('Enter')
  await ready(page)
  await command(page, 'ls', 'saved')
  await submit(page, 'poweroff')
  await halted(page)
})

test('Vite preview revalidates the shell and caches hashed payloads', async ({ request }) => {
  const missing = await request.get('/assets/does-not-exist.js')
  expect(missing.status()).toBe(404)
  expect(missing.headers()['cache-control'] ?? '').not.toContain('immutable')
  const manifest = await request.get('/python-stdlib.json')
  const { files } = await manifest.json()
  const index = await request.get('/')
  const script = (await index.text()).match(/src="(\/assets\/[^"]+.js)"/)![1]!
  for (const response of [manifest, index]) {
    expect(response.headers()['cache-control']).toBe('no-cache')
    expect(response.headers().etag).toBeTruthy()
  }
  for (const url of [script, '/' + files[0].url]) {
    const response = await request.get(url)
    expect(response.ok()).toBe(true)
    expect(response.headers()['cache-control']).toBe('public, max-age=31536000, immutable')
  }
})
