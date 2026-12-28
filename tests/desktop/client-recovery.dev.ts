import { expect, test, type Page } from '@playwright/test'
import type { RecoveryPage } from '../../desktop-preview/client-recovery'
import { closeFiles, openPreview, task } from './files-preview'

async function recoverPreview(page: Page, retry: boolean) {
  await page.evaluate(() => (window as RecoveryPage).recovery.fail())
  const button = page.getByRole('button', { name: 'Retry view' })
  await expect(button).toBeFocused()
  await expect(page.getByRole('alert')).toContainText('Files')
  if (retry) {
    await task(page, 'Settings').click()
    await expect(task(page, 'Settings')).toHaveAttribute('aria-current', 'true')
    await task(page, 'Files').click()
    await button.click()
  } else {
    await page.evaluate(() => (window as RecoveryPage).recovery.refresh())
  }
  await expect(button).toHaveCount(0)
}

for (const retry of [true, false]) {
  const recovery = retry ? 'Retry' : 'a model refresh'
  test(`a failed Files preview receives Escape after ${recovery}`, async ({ page }) => {
    const diagnostics: string[] = []
    const reports: string[] = []
    page.on('pageerror', (error) => diagnostics.push(error.stack ?? error.message))
    await page.goto('/')
    await task(page, 'Settings').click()
    page.on('console', (message) => {
      if (message.type() === 'error') reports.push(message.text())
      if (message.type() === 'warning' && /^\[[A-Z][A-Z0-9_]+\]/.test(message.text()))
        diagnostics.push(message.text())
    })
    await page.addScriptTag({ type: 'module', url: '/client-recovery.ts' })
    const subscriptions = () =>
      page.evaluate(() => (window as RecoveryPage).recovery.subscriptions())
    try {
      const { item, preview } = await openPreview(page)
      const original = await preview.elementHandle()
      await recoverPreview(page, retry)
      await expect(preview).toBeFocused()
      expect(await original.evaluate((node) => node === document.activeElement)).toBe(true)
      await page.keyboard.press('Escape')
      await expect(item).toBeVisible()
      await expect(preview).toHaveCount(0)
      expect(await subscriptions()).toEqual({ active: 1, peak: 1 })
      await closeFiles(page)
      await expect.poll(subscriptions).toEqual({ active: 0, peak: 1 })
      await expect(task(page, 'Settings')).toHaveAttribute('aria-current', 'true')
    } finally {
      await page.evaluate(() => (window as RecoveryPage).recovery.restore())
    }
    expect(diagnostics).toEqual([])
    expect(reports).toEqual([expect.stringMatching(/^Could not render Files\.(?:\s|$)/)])
  })
}
