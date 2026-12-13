import { expect, type Page } from '@playwright/test'
import { current, open, ready, test } from './workspace'

const busy = 'Workspace busy'
async function contender(owner: Page) {
  await open(owner)
  const other = await owner.context().newPage()
  await other.goto('/')
  await expect(other.getByRole('status')).toContainText(busy)
  return other
}

async function take(page: Page) {
  await page.getByRole('button', { name: 'Take over' }).click()
}

test('idle handoff checkpoints and closes the old owner', async ({ page }) => {
  const other = await contender(page)
  const owner = await current(page)
  await owner.evaluate((s) => s.runtime.filesystem.writeFile('/home/user/note', 'handoff'))
  await take(other)
  await ready(other)
  await expect(page.getByRole('status')).toContainText('lost ownership')
  await expect(page.getByRole('button', { name: 'Reopen' })).toBeVisible()
  const successor = await current(other)
  expect(await successor.evaluate((s) => s.runtime.filesystem.readText('/home/user/note'))).toBe(
    'handoff',
  )
})

test('running work declines takeover, then reset cancels and joins it', async ({ page }) => {
  const other = await contender(page)
  const owner = await current(page)
  const work = owner.evaluate((session) =>
    session.run(
      (signal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true })
        }),
    ),
  )
  await expect(page.locator('#phase')).toHaveText('Running')
  await take(other)
  await expect(other.getByRole('status')).toContainText('declined')
  await expect(page.locator('#phase')).toHaveText('Running')
  page.once('dialog', (dialog) => void dialog.accept())
  await page.getByRole('button', { name: 'Reset home' }).click()
  await work
  await expect(page.getByRole('status')).toContainText('Home reset.')
})

async function watchBoots(page: Page) {
  const handle = await current(page)
  return handle.evaluateHandle(({ platform }) => {
    const calls: { grace?: number; policy?: string }[] = []
    const create = platform.createRuntime
    platform.createRuntime = (options) => {
      calls.push({
        grace: options.workspaceOwnership?.reloadGraceMs,
        policy: options.filesystem?.onBusy,
      })
      return create(options)
    }
    return calls
  })
}

test('owner closes before takeover, one immediate OPFS open succeeds', async ({ page }) => {
  const other = await contender(page)
  const calls = await watchBoots(other)
  await page.close()
  await take(other)
  await ready(other)
  expect(await calls.jsonValue()).toEqual([{ grace: 0, policy: 'error' }])
})

test('an unresponsive writer keeps the lease through one immediate open', async ({ page }) => {
  const other = await contender(page)
  const calls = await watchBoots(other)
  await page.close()
  // Hold the same exclusive lock without a cooperating runtime.
  const release = await other.evaluateHandle(async () => {
    const held = Promise.withResolvers<void>()
    const stop = Promise.withResolvers<void>()
    const done = navigator.locks.request('waffle-diskfs-lock-waffle-os', async () => {
      held.resolve()
      await stop.promise
    })
    await held.promise
    return () => {
      stop.resolve()
      return done
    }
  })
  try {
    await take(other)
    await expect.poll(() => calls.jsonValue()).toEqual([{ grace: 0, policy: 'error' }])
    await expect(other.getByRole('status')).toContainText(busy)
    expect(await calls.jsonValue()).toHaveLength(1)
  } finally {
    await release.evaluate((stop) => stop())
  }
  await other.getByRole('button', { name: 'Retry' }).click()
  await ready(other)
})
