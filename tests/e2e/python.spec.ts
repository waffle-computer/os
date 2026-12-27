import { expect, type Request } from '@playwright/test'
import { current, open, ready, reset, test, TOTAL_PROGRAMS, WorkspaceProfile } from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })

const archive = '**/python-stdlib.tgz'

test('bad archive bytes never publish Python and can be retried', async ({ page }) => {
  test.setTimeout(180_000)
  await page.route(archive, (route) => route.fulfill({ body: 'broken' }), { times: 1 })
  await open(page)
  const owner = await current(page)
  const state = () =>
    owner.evaluate((s) => s.listPrograms().find((unit) => unit.name === 'python')?.state.kind)
  await expect.poll(state, { timeout: 120_000 }).toBe('failed')
  const payload = () =>
    owner.evaluate(async ({ runtime: { filesystem } }) => {
      const paths = [
        '/usr/local/lib/python3.15/os.py',
        '/usr/local/lib/python3.15/json/__init__.py',
        '/usr/local/lib/python3.15/lib-dynload',
      ]
      return Promise.all(paths.map(async (path) => Boolean(await filesystem.lookup(path))))
    })
  expect(await payload()).toEqual([false, false, false])
  await owner.evaluate((s) => s.installProgram('python3'))
  expect(await state()).toBe('installed')
  expect(await payload()).toEqual([true, true, true])
})

test('reset cancels a stalled archive and preserves the selected generation', async ({ page }) => {
  test.setTimeout(180_000)
  const release = Promise.withResolvers<void>()
  const requests: Request[] = []
  const waiting = () => requests.filter((request) => request.failure() === null)
  await page.route(archive, async (route) => {
    requests.push(route.request())
    await release.promise
    await route.continue()
  })
  try {
    await open(page)
    const owner = await current(page)
    await owner.evaluate((s) => s.runtime.filesystem.writeFile('/home/user/note', 'old'))
    const status = () => owner.evaluate((s) => s.status())
    await expect.poll(status, { timeout: 120_000 }).toMatchObject({
      installed: TOTAL_PROGRAMS - 1,
    })
    const before = await status()
    // The download may have used up its attempts while the other programs installed. Asking for
    // Python joins a running download or starts a new one.
    const install = owner.evaluate((s) =>
      s.installProgram('python3').then(
        () => 'installed',
        () => 'stopped',
      ),
    )
    await expect.poll(() => waiting().length).toBeGreaterThan(0)
    const stalled = waiting()
    await reset(page)
    await expect(page.getByRole('status')).toContainText('Home reset.')
    await ready(page)
    expect(await status()).toMatchObject({
      generation: before.generation,
      installed: before.installed,
    })
    expect(await owner.evaluate((s) => s.runtime.filesystem.lookup('/home/user/note'))).toBeFalsy()
    expect(await install).toBe('stopped')
    // The new boot may ask for the archive again, so only the requests from before it must be over.
    for (const request of stalled) expect(request.failure()).not.toBeNull()
  } finally {
    release.resolve()
  }
})
