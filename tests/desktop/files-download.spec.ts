import { readFile } from 'node:fs/promises'
import { expect, type Page } from '@playwright/test'
import { unpackTar } from 'modern-tar'
import { openPreview, task } from './files-preview'
import { persistentTest as test } from './persistent-test'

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

test('another tab can download while the first file is still being written', async ({
  page,
  context,
}) => {
  const first = await context.newPage()
  try {
    await first.addInitScript(() => Reflect.deleteProperty(window, 'showSaveFilePicker'))
    await first.goto('/')
    await openPreview(first)
    const barrier = await first.evaluateHandle(() => {
      const writing = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const prototype = FileSystemWritableFileStream.prototype
      const original = prototype.write
      prototype.write = async function (data) {
        await original.call(this, data)
        writing.resolve()
        await resume.promise
      }
      return { writing: writing.promise, resume: resume.resolve }
    })
    await button(first, 'Download').click()
    await barrier.evaluate((gate) => gate.writing)
    await page.bringToFront()
    await openPreview(page)
    await button(page, 'Download').click()
    const link = (tab: Page) => tab.getByRole('link', { name: 'Save README.md' })
    await expect(link(page)).toBeVisible()
    await barrier.evaluate((gate) => gate.resume())
    await first.bringToFront()
    await expect(link(first)).toBeVisible()
    await button(first, 'Dismiss').click()
    await page.bringToFront()
    await button(page, 'Dismiss').click()
  } finally {
    await first.close()
  }
})
