import { expect, type Page } from '@playwright/test'
import { ShellMode } from '../../src/shell-mode'
import { promptConsumer, switchPrompts } from './prompt-consumer'
import {
  closeSession,
  confirmBar,
  current,
  open,
  ready,
  reset,
  test,
  type Fixture,
  WorkspaceProfile,
} from './workspace'

test.describe('cold image checkpoint', () => {
  test.use({ workspaceProfile: WorkspaceProfile.Cold })

  test('checkpoints home across reload and keeps the installed image', async ({ page }) => {
    await open(page)
    const owner = await current(page)
    await owner.evaluate(async (session) => {
      const fs = session.runtime.filesystem
      await fs.writeFile('/home/user/note', 'keep me')
      await session.installProgram('ls')
      const saved = await session.checkpoint()
      if (!saved.ok) throw new Error(saved.error)
    })
    await page.reload()
    await ready(page)
    const fresh = await current(page)
    expect(
      await fresh.evaluate((session) => session.runtime.filesystem.readText('/home/user/note')),
    ).toBe('keep me')
    expect(
      await fresh.evaluate((session) =>
        session.runtime.filesystem.stat('/bin/ls', { follow: true }),
      ),
    ).toBeTruthy()
  })
})

test('cancel keeps files, confirmed reset removes only home and reopens', async ({ page }) => {
  await open(page)
  const owner = await current(page)
  await owner.evaluate(async ({ runtime: { filesystem: fs } }) => {
    await fs.writeFile('/home/user/note', 'old')
    await fs.writeFile('/keep.txt', 'outside')
    const root = await fs.root('/')
    await root.symlink('/keep.txt', 'home/user/link')
    await root.close()
  })
  await reset(page, false)
  expect(await owner.evaluate((s) => s.runtime.filesystem.readText('/home/user/note'))).toBe('old')
  await reset(page)
  await expect(page.getByRole('status')).toContainText('Home reset.')
  await ready(page)
  expect(await owner.evaluate((s) => s.runtime.filesystem.lookup('/home/user/note'))).toBeFalsy()
  expect(await owner.evaluate((s) => s.runtime.filesystem.readText('/keep.txt'))).toBe('outside')
  await owner.evaluate((s) => s.runtime.filesystem.writeFile('/home/user/new', 'fresh'))
  await closeSession(page)
  await page.keyboard.press('Enter')
  await ready(page)
  expect(await owner.evaluate((s) => s.runtime.filesystem.readText('/home/user/new'))).toBe('fresh')
})

test('a parent symlink cannot redirect deletion outside home', async ({ page }) => {
  await open(page)
  const owner = await current(page)
  await owner.evaluate(async ({ runtime: { filesystem: fs } }) => {
    await fs.mkdirp('/outside/user')
    await fs.writeFile('/outside/user/note', 'keep')
    const root = await fs.root('/')
    await root.rename('home', 'old')
    await root.symlink('/outside', 'home')
    await root.close()
  })
  await reset(page)
  await expect(page.getByRole('status')).toContainText('partially removed')
  expect(await owner.evaluate((s) => s.runtime.filesystem.readText('/outside/user/note'))).toBe(
    'keep',
  )
})

async function failReset(page: Page) {
  await open(page)
  const owner = await current(page)
  await closeSession(page)
  await owner.evaluate(failNextSync)
  await page.keyboard.press('Enter')
  await ready(page)
  await reset(page)
  await expect(page.getByRole('status')).toContainText('partially removed. sync refused')
  const retryBar = confirmBar(page, 'retry-reset')
  await expect(retryBar).toBeVisible()
  await expect(retryBar.getByRole('button', { name: 'Retry reset' })).not.toBeFocused()
  return retryBar
}

test('failed rooted sync reports partial removal and allows a confirmed retry via host bar', async ({
  page,
}) => {
  const retryBar = await failReset(page)
  await page.keyboard.press('Escape')
  await expect(retryBar).toBeVisible()
  await retryBar.locator('[data-action="confirm"]').click()
  await expect(page.getByRole('status')).toContainText('Home reset.')
  await ready(page)
})

test('Escape and detach leave a failed reset available until explicit Close session', async ({
  page,
}) => {
  await promptConsumer(page, ShellMode.Console)
  const question = await failReset(page)
  const owner = await current(page)
  const failure = await owner.evaluateHandle((s) => s.state)
  const close = await question.getByRole('button', { name: 'Close session' }).elementHandle()
  await switchPrompts(page, 'Detach')
  await expect(question).toHaveCount(0)
  await switchPrompts(page, 'Custom')
  const dialog = page.getByRole('alertdialog')
  await expect(dialog.getByLabel('Private note')).toBeVisible()
  await page.keyboard.press('Escape')
  await close!.evaluate((el) => (el as HTMLButtonElement).click())
  expect(
    await owner.evaluate((s, previous) => s.state === previous && s.state.resetFailed, failure),
  ).toBe(true)
  await dialog.getByRole('button', { name: 'Close session' }).press('Space')
  await expect(dialog.getByRole('button', { name: 'Boot', exact: true })).toBeVisible()
})

// Keep the real root, unlink and directory creation. Fail the first commit only.
function failNextSync({ platform }: Fixture) {
  const create = platform.createRuntime
  async function refuse(): Promise<never> {
    throw new Error('sync refused')
  }
  platform.createRuntime = (options) => {
    platform.createRuntime = create
    const runtime = create(options)
    const fs = runtime.filesystem
    let fail = true
    const root: typeof fs.root = async (...args) => {
      const handle = await fs.root(...args)
      const unlink = handle.unlink.bind(handle)
      handle.unlink = async (path, opts) => {
        if (fail && path === 'home/user') handle.sync = refuse
        if (path === 'home/user') fail = false
        return unlink(path, opts)
      }
      return handle
    }
    const filesystem = Object.create(fs, { root: { value: root } })
    return Object.create(runtime, { filesystem: { value: filesystem } })
  }
}
