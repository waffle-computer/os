import { expect, type Page } from '@playwright/test'
import { Phase } from '../../src/session/state'
import { BOOT_PACKAGE, TERMINAL_WASM } from './early'
import { holdAsset, waitForAsset } from './held-asset'
import { navigate } from './navigation'
import { test, WorkspaceProfile } from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })

test.describe.configure({ timeout: 120_000 })

/** The page has asked for bash, and the boot has yet to want it. */
const untakenBash = (page: Page) =>
  page.evaluate(() => {
    const files = Array.from(globalThis.waffleEarly!.downloads.keys())
    return files.some((file) => file.endsWith('/bash.wasm'))
  })

test('a file that the boot wants after the wait starts is still held', async ({ page }) => {
  const terminal = await holdAsset(page, TERMINAL_WASM)
  const boot = await holdAsset(page, BOOT_PACKAGE)
  await navigate(page, '/')
  await waitForAsset(page, terminal)
  expect(await untakenBash(page)).toBe(true)
  const waiting = waitForAsset(page, boot)
  terminal.release()
  await waiting
  expect(await untakenBash(page)).toBe(false)
  await expect(page.getByRole('status')).toContainText('Booting')
  boot.release()
})

test('a request that arrived before the wait needs no second request', async ({ page }) => {
  const terminal = await holdAsset(page, TERMINAL_WASM)
  await navigate(page, '/')
  await terminal.requested
  await waitForAsset(page, terminal)
  terminal.release()
})

test('a failed session ends the wait with its message', async ({ page }, info) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined }))
  const boot = await holdAsset(page, BOOT_PACKAGE)
  await navigate(page, '/')
  const message = 'Web Locks API is required for workspace presence'
  const waiting = waitForAsset(page, boot)
  await expect(waiting).rejects.toThrow(message)
  // Even a broken lock query must leave the session's failure in the report.
  const report = info.attachments.find((item) => item.name === 'boot.json')
  const body = report!.body!.toString()
  await expect(waiting).rejects.toThrow(body)
  expect(JSON.parse(body)).toMatchObject({
    session: { phase: Phase.Failed, message: expect.stringContaining(message) },
  })
})
