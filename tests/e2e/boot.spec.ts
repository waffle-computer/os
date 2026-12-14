import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { expect, type Page } from '@playwright/test'
import { command, submit } from './console'
import { closeSession, current, halted, open, ready, screen, test } from './workspace'

test('boot prints three timed steps and provisioning finishes without disturbing the prompt', async ({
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
  expect(log).toContain('[  OK  ] Installed 0/41 system programs on OPFS')
  expect(log.match(/^\[  OK  \].+ \(\d+(?: ms|\.\d{2} s)\)$/gm)).toHaveLength(3)
  expect(log.match(/^ ?[▀▄█]{10,12}/gm)).toHaveLength(5)
  expect(log).toMatch(/Booted in \d+\.\d{2} s on \d+ CPUs/)
  expect(log).toContain('Source  github.com/waffle-computer/os')
  expect(log).toContain('Help    type help, pkg list, status, or reset')
  expect(log).toContain('\n\nWelcome to Waffle OS (wasm32-wasi)\n~ $')
  const session = await current(page)
  await expect
    .poll(() => session.evaluate((s) => s.status()), { timeout: 120_000 })
    .toMatchObject({ installed: 41, total: 41, pending: 0, failed: 0 })
  expect(await screen(page)).toBe(log)
  const requests: string[] = []
  page.on('request', (request) => {
    if (/\.wasm$|python-stdlib/.test(request.url())) requests.push(request.url())
  })
  await command(page, 'ls')
  await command(page, "python3 -c 'print(6 * 7)'", '42')
  expect(requests).toEqual([])
  await submit(page, 'status')
  await expect
    .poll(() => screen(page))
    .toMatch(
      /\/home\/user on OPFS\nStorage: \d+ bytes used, \d+ bytes quota\nPersisted: (true|false|unknown)\nPrograms: 41\/41 installed, 0 pending, 0 failed\nImage: [a-f0-9]{64}\nTerminal: \d+x\d+\n~ \$$/,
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
      .toMatch(
        /Programs: \d+\/41 installed, \d+ pending, 0 failed\nImage: [a-f0-9]{64}\nTerminal: \d+x\d+\n~ \$$/,
      )
    const session = await current(page)
    await submit(page, 'ls')
    await expect.poll(() => screen(page)).toMatch(/~ \$ ls$/)
    expect(await session.evaluate((s) => s.attached)).toBe(false)
    await page.keyboard.press('Control+c')
    await expect.poll(() => screen(page)).toMatch(/ls cancelled\n~ \$$/)
    await command(page, 'pwd', '/home/user')
    await submit(page, 'ls')
    await expect.poll(() => screen(page)).toMatch(/~ \$ ls$/)
  } finally {
    release()
  }
  await expect.poll(() => screen(page)).toMatch(/~ \$ ls\n~ \$$/)
  expect(requests).toHaveLength(1)
  await closeSession(page)
})

test('reload and shutdown work with the Python archive held', async ({ page }) => {
  const { requests, release } = await hold(page, '**/assets/python-stdlib-*.tgz')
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
    expect(installed.length).toBeGreaterThan(0)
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

test('a failed install still boots and pkg install retries it', async ({ page }) => {
  test.setTimeout(180_000)
  await page.route('**/assets/jq-*.wasm', (route) => route.fulfill({ status: 503 }), { times: 1 })
  await open(page, '/')
  const session = await current(page)
  await expect
    .poll(() => session.evaluate((s) => s.status()), { timeout: 120_000 })
    .toMatchObject({ installed: 40, total: 41, pending: 0, failed: 1 })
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
  const index = await request.get('/')
  expect(index.headers()['cache-control']).toBe('no-cache')
  const archive = readdirSync('dist/assets').find((file) => file.endsWith('.tgz'))!
  const response = await request.get('/assets/' + archive)
  expect(response.headers()['cache-control']).toBe('public, max-age=31536000, immutable')
  expect(response.headers()['content-encoding']).toBeUndefined()
  expect(
    createHash('sha256')
      .update(await response.body())
      .digest('hex'),
  ).toBe(
    createHash('sha256')
      .update(readFileSync('node_modules/@waffle-os/python/assets/python-stdlib.tgz'))
      .digest('hex'),
  )
})

test('captured alias waits without a PTY and cancellation detaches just one waiter', async ({
  page,
}) => {
  const { requests, release } = await hold(page, '**/assets/ls-*.wasm')
  try {
    await open(page)
    const owner = await current(page)
    await expect.poll(() => requests.length).toBe(1)
    const waits = await owner.evaluateHandle((s) => {
      const controller = new AbortController()
      const aborted = s.runCaptured('ls', [], { signal: controller.signal }).then(
        () => false,
        () => true,
      )
      const other = s.runCaptured('/bin/ls', [])
      return { controller, aborted, other }
    })
    await command(page, 'pwd', '/home/user')
    expect(await owner.evaluate((s) => [s.attached, s.state.phase])).toEqual([false, 'ready'])
    expect(
      await waits.evaluate(({ controller, aborted }) => {
        controller.abort()
        return aborted
      }),
    ).toBe(true)
    release()
    expect(await waits.evaluate(async ({ other }) => (await other).exit)).toMatchObject({ code: 0 })
    expect(requests).toHaveLength(1)
  } finally {
    release()
  }
})

test('a user executable wins while a stalled tool holds Python for the last switch', async ({
  page,
}) => {
  test.setTimeout(120_000)
  const { requests, release } = await hold(page, '**/assets/ls-*.wasm')
  try {
    await open(page)
    const owner = await current(page)
    await command(page, 'cp /bin/echo ls')
    await command(page, 'export PATH=/home/user:/usr/bin:/bin')
    await command(page, 'ls user', 'user')
    await command(page, 'unset PATH')
    await command(page, 'ls', 'ls could not start (Command not found)')
    await command(page, './ls explicit', 'explicit')
    const waiting = () =>
      owner.evaluate(async (s) => {
        const status = await s.status()
        const prepared: { unit: { name: string } }[] = Reflect.get(
          Reflect.get(s, 'image'),
          'complete',
        )
        return { pending: status.pending, verified: prepared.some((p) => p.unit.name === 'python') }
      })
    await expect.poll(waiting, { timeout: 60_000 }).toEqual({ pending: 2, verified: true })
    const switches = await owner.evaluateHandle((s) => {
      const fs = s.runtime.filesystem
      const observed: string[] = []
      const open = fs.root.bind(fs)
      const observe: typeof fs.root = async (...args) => {
        const root = await open(...args)
        const replace = root.replaceSymlink.bind(root)
        root.replaceSymlink = async (...params) => {
          const receipt = await replace(...params)
          observed.push(String(params[1]))
          return receipt
        }
        return root
      }
      // The public runtime filesystem is immutable. Observe the session's rooted calls.
      Reflect.set(Reflect.get(s, 'image'), 'fs', Object.create(fs, { root: { value: observe } }))
      return observed
    })
    release()
    await owner.evaluate((s) => s.installProgram('python3'))
    await command(page, "/usr/bin/python3 -c 'print(42)'", '42')
    const state = await owner.evaluate((s) => s.status())
    expect(state.pending).toBe(0)
    expect(await switches.jsonValue()).toEqual(['images/' + state.generation])
    expect(requests).toHaveLength(1)
  } finally {
    release()
  }
})
