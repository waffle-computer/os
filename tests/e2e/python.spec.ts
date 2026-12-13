import { expect } from '@playwright/test'
import { current, open, ready, reset, test, type Fixture } from './workspace'

const blobs = '**/python-blobs/*'

test('a missing stdlib blob leaves no payload and the same handle can retry', async ({ page }) => {
  test.setTimeout(180_000)
  await open(page)
  const owner = await current(page)
  await page.route(blobs, (route) => route.fulfill({ status: 404 }), { times: 1 })
  const before = await owner.evaluateHandle((s) => s.runtime.programs.get('/usr/bin/python')!)
  const failure = await owner.evaluate(async (s) => {
    try {
      await s.installProgram('python')
    } catch (error) {
      // Sibling fetch cancellations can accompany the first failure on WebKit.
      const cause = error instanceof AggregateError ? error.errors[0] : error
      return cause instanceof Error ? cause.message : undefined
    }
    return undefined
  })
  expect(failure).toMatch(/Python payload fetch failed.*404/)
  expect(await before.evaluate((handle) => handle.state.kind)).toBe('error')
  const payload = () =>
    owner.evaluate(async ({ runtime: { filesystem } }) => {
      const paths = [
        '/Lib/os.py',
        '/Lib/json/__init__.py',
        '/cross-build/wasm32-wasip1/pybuilddir.txt',
      ]
      return Promise.all(paths.map(async (path) => Boolean(await filesystem.lookup(path))))
    })
  expect(await payload()).toEqual([false, false, false])
  await owner.evaluate((s) => s.installProgram('python3'))
  expect(await before.evaluate((handle) => handle.state.kind)).toBe('loaded')
  expect(await payload()).toEqual([true, true, true])
})

// Record real filesystem completions, including the receipt, before entering disposal.
function observeReset(session: Fixture) {
  const events: string[] = []
  const { runtime } = session
  const fs = runtime.filesystem
  const root: typeof fs.root = async (...args) => {
    const handle = await fs.root(...args)
    const unlink = handle.unlink.bind(handle)
    const sync = handle.sync.bind(handle)
    handle.unlink = async (...params) => {
      const removed = await unlink(...params)
      events.push(`unlink ${params[0]} ${removed}`)
      return removed
    }
    handle.sync = async (...params) => {
      const receipt = await sync(...params)
      events.push(receipt.kind)
      return receipt
    }
    return handle
  }
  const filesystem = Object.create(fs, { root: { value: root } })
  const dispose = () => {
    events.push('dispose')
    return runtime.dispose()
  }
  session.runtime = Object.create(runtime, {
    filesystem: { value: filesystem },
    dispose: { value: dispose },
  })
  return events
}

test('reset commits home while a Python fetch is still held and reopens after disposal', async ({
  page,
}) => {
  await open(page)
  const owner = await current(page)
  await owner.evaluate((s) => s.runtime.filesystem.writeFile('/home/user/note', 'old'))
  const events = await owner.evaluateHandle(observeReset)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  // Keep interception active for the whole parallel batch. A one-shot route
  // can release the stalled request as sibling requests continue in Chromium.
  await page.route(blobs, async (route) => {
    started.resolve()
    await release.promise
    await route.continue()
  })
  const preload = owner.evaluate((s) =>
    s.installProgram('python').then(
      () => true,
      () => false,
    ),
  )
  try {
    await started.promise
    await reset(page)
    await expect
      .poll(() => events.jsonValue())
      .toEqual(['unlink home/user true', 'durable', 'dispose'])
    await expect(page.getByRole('status')).toHaveText('Resetting home')
  } finally {
    release.resolve()
  }
  expect(await preload).toBe(false)
  await ready(page)
  await expect(page.getByRole('status')).toContainText('Home reset.')
  expect(await owner.evaluate((s) => s.runtime.filesystem.lookup('/home/user/note'))).toBeFalsy()
  expect(await owner.evaluate((s) => s.runtime.programs.get('/usr/bin/python')?.state.kind)).toBe(
    'registered',
  )
})
