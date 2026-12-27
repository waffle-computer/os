import { expect, test as base } from '@playwright/test'
import type * as FilesConsumer from '../../desktop-preview/files-consumer'
import type * as Files from '../../src/desktop/files/model'
import { Kind } from '../../src/session/home/files'

const test = base.extend({
  page: async ({ page }, use) => {
    const diagnostics: string[] = []
    page.on('pageerror', (error) => diagnostics.push(error.stack ?? error.message))
    page.on('console', (message) => {
      if (message.type() !== 'warning' && message.type() !== 'error') return
      if (/^\[[A-Z][A-Z0-9_]+\]/.test(message.text())) diagnostics.push(message.text())
    })
    await use(page)
    expect(diagnostics).toEqual([])
  },
})

test('the development desktop navigates and updates Files without Solid diagnostics', async ({
  page,
}) => {
  await page.goto('/')
  await expect(page.getByRole('textbox', { name: 'Terminal input' })).toBeVisible()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const taskbar = page.getByRole('navigation', { name: 'Taskbar' })
  await expect(button('Files').locator('img')).toHaveAttribute('draggable', 'false')
  await expect(taskbar.locator('img:not([draggable="false"])')).toHaveCount(0)
  await button('All workspaces').click()
  await button('New workspace').click()
  await button('Remove Desktop 4').click()
  await button('Done').click()
  await button('Files').click()
  await button('docs').click()
  await expect(button('composition.md')).toBeVisible()
  await button('Back').click()
  const original = await button('README.md').elementHandle()
  await button('New file').click()
  const name = page.getByRole('textbox', { name: 'Name', exact: true })
  await expect(name).toHaveAttribute('spellcheck', 'false')
  await name.fill('draft.txt')
  await name.press('Enter')
  await expect(button('draft.txt')).toBeVisible()
  expect(await original.evaluate((node) => node.isConnected)).toBe(true)
  await button('draft.txt').press('F2')
  await expect(name).toHaveValue('draft.txt')
  await name.fill('saved.txt')
  await name.press('Enter')
  await expect(button('saved.txt')).toBeVisible()
  await page
    .locator('.wos-win[data-app-id="Files"]')
    .getByRole('button', { name: 'Close window' })
    .click()
  await expect(button('saved.txt')).toHaveCount(0)
  await button('Files').click()
  await expect(button('saved.txt')).toBeVisible()
})

test('Files preserves focus on external changes and releases each model', async ({ page }) => {
  // Each page owns one Waffle runtime. This consumer also owns its two Homes.
  await page.goto('/files-consumer.html')
  const files = await page.evaluateHandle(async (path) => {
    const consumer: typeof FilesConsumer = await import(path)
    return consumer.mountFiles()
  }, '/files-consumer.tsx')
  const subscriptions = () => files.evaluate((client) => client.subscriptions())
  const items = page.getByRole('list', { name: 'Folder contents' })
  const notes = items.getByRole('button', { name: 'notes', exact: true })
  try {
    const create = page.getByRole('button', { name: 'New file', exact: true })
    await expect(create).toBeVisible()
    expect(await subscriptions()).toEqual([1, 0])
    const search = page.getByRole('button', { name: 'Search folder' })
    await search.click()
    const filter = page.getByRole('searchbox', { name: 'Filter this folder' })
    await expect(filter).toBeFocused()
    await filter.fill('note')
    await filter.evaluate((input: HTMLInputElement) => input.setSelectionRange(1, 3))
    await files.evaluate((client) => client.add('notebook'))
    await expect(items.getByText('notebook')).toBeVisible()
    await expect(filter).toBeFocused()
    await expect(filter).toHaveValue('note')
    expect(
      await filter.evaluate((input: HTMLInputElement) => [
        input.selectionStart,
        input.selectionEnd,
      ]),
    ).toEqual([1, 3])
    await search.click()

    await notes.focus()
    await files.evaluate((client) => client.add('archive'))
    await expect(items.getByText('archive')).toBeVisible()
    await expect(notes).toBeFocused()
    await notes.press('F2')
    const name = page.getByRole('textbox', { name: 'Name', exact: true })
    await name.fill('unsaved')
    await files.evaluate((client) => client.add('other'))
    await expect(page.getByText('other', { exact: true }).first()).toBeVisible()
    await expect(name).toBeFocused()
    await expect(name).toHaveValue('unsaved')

    await files.evaluate((client) => client.replace())
    await expect(name).toHaveCount(0)
    await expect(notes.locator('.wf-folder')).toBeVisible()
    await expect(create).toHaveCount(0)
    await expect(items.getByRole('button', { name: 'Actions for notes' })).toHaveCount(0)
    expect(await subscriptions()).toEqual([0, 1])
    await notes.click()
    await expect(items).toHaveText('This folder is empty')
  } finally {
    await files.evaluate((client) => client.dispose())
    expect(await subscriptions()).toEqual([0, 0])
    await files.dispose()
  }
})

test('an open command bar keeps its selection across Home updates and releases it on exit', async ({
  page,
}) => {
  await page.goto('/')
  const launcher = page.getByRole('button', { name: 'Command bar', exact: true })
  await expect(launcher).toBeVisible()
  const home = await page.evaluateHandle(async (kind) => {
    const path = performance
      .getEntriesByType('resource')
      .find((entry) => entry.name.includes('/src/desktop/files/model.ts'))?.name
    if (!path) throw new Error('Files did not load')
    const { FilesModel }: typeof Files = await import(path)
    const follow = FilesModel.prototype.followSearch
    let active = 0
    let create: () => Promise<boolean>
    FilesModel.prototype.followSearch = function (listener) {
      create = () => this.create('added.md', kind)
      active++
      const stop = follow.call(this, listener)
      return () => {
        active--
        stop()
      }
    }
    return {
      active: () => active,
      create: () => create(),
      restore() {
        FilesModel.prototype.followSearch = follow
      },
    }
  }, Kind.File)
  const subscriptions = () => home.evaluate((client) => client.active())
  const query = page.getByRole('combobox', { name: 'Search commands' })
  try {
    await launcher.click()
    await query.fill('.md')
    await expect(page.getByRole('option', { name: 'README.md' })).toBeVisible()
    expect(await subscriptions()).toBe(1)
    await query.press('ArrowDown')
    const selected = page.getByRole('option', { selected: true })
    const name = await selected.getAttribute('aria-label')
    expect(await home.evaluate((client) => client.create())).toBe(true)
    await expect(page.getByRole('option', { name: 'added.md' })).toBeVisible()
    await expect(selected).toHaveAttribute('aria-label', name!)
    await expect(query).toBeFocused()
    await query.press('Escape')
    await expect.poll(subscriptions).toBe(0)
    await launcher.click()
    await expect.poll(subscriptions).toBe(1)
    await query.fill('Lock screen')
    await query.press('Enter')
    await expect(page.getByRole('dialog', { name: 'Locked' })).toBeVisible()
    await expect.poll(subscriptions).toBe(0)
  } finally {
    await home.evaluate((client) => client.restore())
    await home.dispose()
  }
})
