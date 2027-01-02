import { expect, type Page } from '@playwright/test'
import { ShellMode } from '../../src/shell-mode'
import { runShellCapture, submit } from './console'
import { navigate } from './navigation'
import { open, ready, test, WorkspaceProfile } from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })

async function status(page: Page) {
  const result = await runShellCapture(page, 'status')
  expect(result.code).toBe(0)
  return result.stdout
}

test('Desktop stays usable with a pending storage request and reads the actual persistence state', async ({
  page,
}) => {
  await page.addInitScript(() => {
    let calls = 0
    Object.defineProperties(StorageManager.prototype, {
      persist: {
        value: () => {
          sessionStorage.setItem('requests', String(++calls))
          return new Promise(() => {})
        },
      },
      persisted: { value: async () => sessionStorage.getItem('granted') === 'yes' },
    })
  })
  await navigate(page, '/?boot=menu')
  const start = page.getByRole('button', { name: /Boot Desktop/ })
  await expect(start).toBeVisible()
  const requests = () => page.evaluate(() => sessionStorage.getItem('requests'))
  expect(await requests()).toBeNull()
  await start.click()
  await ready(page)
  expect(await requests()).toBe('1')
  expect(await status(page)).toContain('Persisted: false')
  await page.evaluate(() => sessionStorage.setItem('granted', 'yes'))
  expect(await status(page)).toContain('Persisted: true')
  expect(await requests()).toBe('1')
})

test('Console asks again at reboot after refusal, without waiting for a decision', async ({
  page,
}) => {
  await page.addInitScript(() => {
    let calls = 0
    Object.defineProperties(StorageManager.prototype, {
      persist: { value: async () => ++calls > 1 },
      persisted: { value: async () => calls > 1 },
    })
  })
  await open(page, '/', ShellMode.Console)
  expect(await status(page)).toContain('Persisted: false')
  await submit(page, 'reboot')
  await expect.poll(() => page.evaluate(() => navigator.storage.persisted())).toBe(true)
  await ready(page)
  expect(await status(page)).toContain('Persisted: true')
})
