import { expect } from '@playwright/test'
import { Phase } from '../../src/session/state'
import { BOOT_PACKAGE, TERMINAL_WASM } from './early'
import { holdAsset, waitForAsset } from './held-asset'
import { navigate } from './navigation'
import { test, WorkspaceProfile } from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })

test.describe.configure({ timeout: 120_000 })

test('a request that arrives after the wait starts is still held', async ({ page }) => {
  const terminal = await holdAsset(page, TERMINAL_WASM)
  const boot = await holdAsset(page, BOOT_PACKAGE)
  await navigate(page, '/')
  await waitForAsset(page, terminal)
  let requested = false
  page.on('request', (request) => {
    if (request.url().endsWith('/bash.wasm')) requested = true
  })
  const waiting = waitForAsset(page, boot)
  terminal.release()
  await waiting
  expect(requested).toBe(true)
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
