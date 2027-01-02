import { readFile } from 'node:fs/promises'
import { expect, type Page, test } from '@playwright/test'
import { unpackTar } from 'modern-tar'
import { openPreview, task } from './files-preview'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

test.beforeEach(async ({ page }) => {
  // Exercise the real download path on browsers that also offer a system save picker.
  await page.addInitScript(() => Reflect.deleteProperty(window, 'showSaveFilePicker'))
  await page.goto('/')
})

async function save(page: Page, name: string) {
  const link = page.getByRole('link', { name: 'Save ' + name, exact: true })
  await expect(link).toBeVisible()
  const url = await link.getAttribute('href')
  const download = page.waitForEvent('download')
  await link.click()
  const file = await download
  expect(file.suggestedFilename()).toBe(name)
  const bytes = await readFile(await file.path())
  await button(page, 'Dismiss').click()
  await expect(link).toHaveCount(0)
  await expect
    .poll(() =>
      page.evaluate(async (href) => {
        try {
          await fetch(href!)
          return true
        } catch {
          return false
        }
      }, url),
    )
    .toBe(false)
  return bytes
}

test('a preview downloads the original file and releases it on dismissal', async ({ page }) => {
  await openPreview(page)
  const text = await page.getByRole('region', { name: 'README.md' }).locator('pre').textContent()
  await button(page, 'Download').click()
  expect((await save(page, 'README.md')).toString()).toBe(text)
  await expect(page.getByRole('region', { name: 'README.md' })).toBeVisible()
})

test.describe('phone', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })

  test('a folder downloads with its files and empty subfolders', async ({ page }) => {
    await task(page, 'Files').tap()
    await button(page, 'Actions for docs').tap()
    await button(page, 'Download').tap()
    const entries = await unpackTar(await save(page, 'docs.tar'), { strict: true })
    const names = entries.map(({ header }) => header.name.replace(/\/$/, ''))
    expect(names).toContain('docs/architecture')
    const file = entries.find(({ header }) => header.name === 'docs/composition.md')
    expect(new TextDecoder().decode(file?.data)).toContain(
      'Files and Terminal share a home directory.',
    )
  })
})
