import { expect } from '@playwright/test'
import { command, submit } from './console'
import { closeSession, current, halted, open, ready, screen, test } from './workspace'

test('the full viewport boots into a hot system image', async ({ page }) => {
  test.setTimeout(180_000)
  await page.goto('/')
  await expect(page.locator('header, nav, dialog')).toHaveCount(0)
  const { width, height } = page.viewportSize()!
  await expect(page.locator('#keys')).toBeHidden()
  expect(await page.locator('#terminal').boundingBox()).toEqual({ x: 0, y: 0, width, height })
  await expect.poll(() => screen(page), { timeout: 120_000 }).toMatch(/~ \$$/)
  const log = await screen(page)
  expect(log).toContain('Waffle OS · POSIX on WebAssembly\n\n')
  expect(log).toContain('[  OK  ] Checked browser features')
  expect(log).toMatch(/\[  OK  \] Mounted OPFS workspace \/home\/user \(\d+\.\d MiB used\)/)
  expect(log).toContain('[  OK  ] Mounted tmpfs on /bin, /usr, /Lib, /cross-build')
  expect(log).toContain('[  OK  ] Registered 40 system programs')
  expect(log).toContain('[  OK  ] Preloaded 40/40 system programs')
  expect(log.match(/^\[  OK  \].+ \(\d+(?: ms|\.\d{2} s)\)$/gm)).toHaveLength(5)
  expect(log.match(/^ ?[▀▄█]{10,12}/gm)).toHaveLength(5)
  expect(log).toMatch(/Booted in \d+\.\d{2} s on \d+ CPUs/)
  expect(log).toContain('Source  github.com/waffle-computer/os')
  expect(log).toContain('Help    type help, pkg list, status, or reset')
  expect(log).toContain('\n\nWelcome to Waffle OS (wasm32-wasi)\n~ $')
  expect(log).not.toContain('Ctrl-C to skip')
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

test('Ctrl-C skips stalled downloads and leaves other commands on demand', async ({ page }) => {
  const release = Promise.withResolvers<void>()
  const requests: string[] = []
  await page.route('**/assets/{ls,cat,echo,touch}-*.wasm', async (route) => {
    requests.push(route.request().url())
    await release.promise
    await route.continue()
  })
  try {
    await page.goto('/')
    await expect.poll(() => requests.length).toBe(4)
    await expect.poll(() => screen(page)).toMatch(/Preloading system image .*0\/40.*Ctrl-C to skip/)
    await page.keyboard.press('Control+c')
    await ready(page)
    expect(await screen(page)).toContain('[ WARN ] Skipped remaining predownload (0/40 ready')
    const session = await current(page)
    expect(await session.evaluate((s) => s.runtime.programs.get('mkdir')?.state.kind)).toBe(
      'registered',
    )
    await command(page, 'mkdir docs')
    expect(await session.evaluate((s) => s.runtime.programs.get('mkdir')?.state.kind)).toBe(
      'loaded',
    )
  } finally {
    release.resolve()
  }
  await command(page, 'ls', 'docs')
})

test('a failed preload still boots and pkg install retries it', async ({ page }) => {
  test.setTimeout(180_000)
  await page.route('**/assets/jq-*.wasm', (route) => route.fulfill({ status: 503 }), { times: 1 })
  await page.goto('/')
  await expect.poll(() => screen(page), { timeout: 120_000 }).toMatch(/~ \$$/)
  expect(await screen(page)).toContain(
    '[ WARN ] Preloaded 39/40 programs (1 failed; use pkg install NAME to retry)',
  )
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
