import { expect, test as base, type ConsoleMessage, type Page } from '@playwright/test'
import { expectNoDiagnostics, expectNoSilentHolds, serializeArtifact } from '@solidjs/diagnostics'
import { captureBrowserArtifact } from '@solidjs/diagnostics/playwright'
import type { FilesPage } from '../../desktop-preview/files-consumer'

const FAILURE_SNAPSHOT_TIMEOUT_MS = 5_000

// The preview needs resizes-content to keep the taskbar above Android's keyboard.
// Some WebKit parsers report the unknown key as an error, with no console arguments.
function viewportNotice(message: ConsoleMessage, previewURL: string) {
  return (
    message.type() === 'error' &&
    message.text() === 'Viewport argument key "interactive-widget" not recognized and ignored.' &&
    message.args().length === 0 &&
    message.location().url === previewURL
  )
}

const test = base.extend({
  page: async ({ page, browserName, baseURL }, use, info) => {
    const diagnostics: string[] = []
    const previewURL = new URL('/', baseURL).href
    let checkViewport = browserName === 'webkit'
    page.on('pageerror', (error) => diagnostics.push(error.stack ?? error.message))
    page.on('console', (message) => {
      if (checkViewport && viewportNotice(message, previewURL)) {
        checkViewport = false
        info.annotations.push({ type: 'WebKit viewport', description: message.text() })
        return
      }
      const solidWarning =
        message.type() === 'warning' && /^\[[A-Z][A-Z0-9_]+\]/.test(message.text())
      if (message.type() === 'error' || solidWarning) diagnostics.push(message.text())
    })
    await use(page)
    if (info.status !== info.expectedStatus || diagnostics.length) {
      // CI prints the log even on a test timeout. The startup status distinguishes module
      // loading from filesystem setup, and the desktop landmarks show when mounting finished.
      const state = await page
        .ariaSnapshot({ depth: 3, timeout: FAILURE_SNAPSHOT_TIMEOUT_MS })
        .catch(String)
      console.error('Development desktop at failure', page.url(), state)
    }
    expect(diagnostics).toEqual([])
  },
})

async function openDesktop(page: Page) {
  await page.goto('/')
  // The load event can precede Vite compiling the desktop's dynamic import on a cold start.
  const startup = page.getByRole('region', { name: 'Waffle OS' })
  await startup.getByRole('status').waitFor({ state: 'hidden' })
  expect(await startup.getByRole('alert').allInnerTexts()).toEqual([])
}

test('the development desktop navigates and updates Files without Solid diagnostics', async ({
  page,
}) => {
  await openDesktop(page)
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
  const files = await page.evaluateHandle(() => (window as FilesPage).filesDriver.mountFiles())
  const subscriptions = () => files.evaluate((client) => client.subscriptions())
  const items = page.getByRole('list', { name: 'Folder contents' })
  const status = page.getByRole('status')
  const notes = items.getByRole('button', { name: 'notes', exact: true })
  try {
    const create = page.getByRole('button', { name: 'New file', exact: true })
    await expect(create).toBeVisible()
    await expect(status).toHaveCount(0)
    expect(await subscriptions()).toEqual([1, 0])
    const search = page.getByRole('button', { name: 'Search folder' })
    await search.click()
    const filter = page.getByRole('searchbox', { name: 'Filter this folder' })
    await expect(filter).toBeFocused()
    await expect(notes).toBeVisible()
    const scenario = 'files-filter-folder'
    const { artifact } = await captureBrowserArtifact(page, () => filter.fill('book'), { scenario })
    await test.info().attach(`${scenario}.json`, {
      contentType: 'application/json',
      body: serializeArtifact(artifact),
    })
    expectNoDiagnostics(artifact)
    expectNoSilentHolds(artifact)
    expect(artifact.attribution?.reruns.map((run) => run.interaction)).toContainEqual(
      expect.objectContaining({ name: 'input', target: 'input' }),
    )
    await expect(items).toHaveText('No matching files')
    await filter.evaluate((input: HTMLInputElement) => input.setSelectionRange(1, 3))
    await files.evaluate((client) => client.add('notebook'))
    await expect(items.getByText('notebook')).toBeVisible()
    await expect(filter).toBeFocused()
    await expect(filter).toHaveValue('book')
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
    await notes.press('F2')
    await notes.press('Delete')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await notes.click()
    await expect(items).toHaveText('This folder is empty')
    await expect(status).toContainText('Refresh')
    await files.evaluate((client) => client.add('notes/today'))
    await expect(items).toHaveText('This folder is empty')
    await page.getByRole('button', { name: 'Refresh', exact: true }).click()
    await expect(items.getByRole('button', { name: 'today', exact: true })).toBeVisible()
    await expect(status).toContainText('Refresh')
  } finally {
    await files.evaluate((client) => client.dispose())
    expect(await subscriptions()).toEqual([0, 0])
    await files.dispose()
  }
})

test('an open command bar keeps its selection across Home updates and releases it on exit', async ({
  page,
}) => {
  await openDesktop(page)
  const launcher = page.getByRole('button', { name: 'Command bar', exact: true })
  await expect(launcher).toBeVisible()
  await page.addScriptTag({ type: 'module', url: '/files-consumer.tsx' })
  const home = await page.evaluateHandle(() => (window as FilesPage).filesDriver.observeSearch())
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

test('removing the highlighted file does not redirect Enter to Close Window', async ({ page }) => {
  await openDesktop(page)
  const terminal = page.getByRole('textbox', { name: 'Terminal input' })
  await expect(terminal).toBeFocused()
  await page.addScriptTag({ type: 'module', url: '/files-consumer.tsx' })
  const home = await page.evaluateHandle(() => (window as FilesPage).filesDriver.observeSearch())
  const query = page.getByRole('combobox', { name: 'Search commands' })
  const results = page.getByRole('listbox', { name: 'Results' })
  const file = results.getByRole('option', { name: 'Close Window.txt', exact: true })
  const close = results.getByRole('option', { name: 'Close Window', exact: true })
  try {
    await page.getByRole('button', { name: 'Command bar' }).click()
    await expect.poll(() => home.evaluate((client) => client.active())).toBe(1)
    expect(await home.evaluate((client) => client.create('Close Window.txt'))).toBe(true)
    await query.fill('Close Window')
    await expect(file).toBeVisible()
    await expect(close).toHaveAttribute('aria-selected', 'true')
    await query.press('ArrowDown')
    await expect(file).toHaveAttribute('aria-selected', 'true')
    expect(await home.evaluate((client) => client.remove('Close Window.txt'))).toBe(true)
    await expect(file).toHaveCount(0)
    await expect(close).toBeVisible()
    await query.press('Enter')
    await expect(page.locator('.wos-terminal-window')).toHaveCount(1)
    await expect(query).toBeFocused()
    await expect(query).not.toHaveAttribute('aria-activedescendant')
    await query.press('ArrowDown')
    await expect(close).toHaveAttribute('aria-selected', 'true')
    await query.press('Escape')
    await expect(terminal).toBeFocused()
  } finally {
    await home.evaluate((client) => client.restore())
    await home.dispose()
  }
})

test('the open command bar follows layout changes without reviving a lost choice', async ({
  page,
}) => {
  await openDesktop(page)
  await page.getByRole('button', { name: 'Command bar', exact: true }).click()
  const query = page.getByRole('combobox', { name: 'Search commands' })
  const option = (name: string) => page.getByRole('option', { name, exact: true })
  const nextLayout = () => query.press('Alt+Shift+Space')
  await query.fill('layout')
  await expect(option('Floating')).toHaveAccessibleDescription('Current')
  await option('Scrolling').hover()
  await expect(option('Scrolling')).toHaveAttribute('aria-selected', 'true')
  await nextLayout()
  await expect(option('Scrolling')).toHaveAccessibleDescription('Current')
  await expect(option('Floating')).not.toHaveAccessibleDescription('Current')
  await expect(option('Scrolling')).toHaveAttribute('aria-selected', 'true')
  await nextLayout()
  await nextLayout()
  await expect(option('Floating')).toHaveAccessibleDescription('Current')

  await query.fill('Left Half')
  const left = option('Left Half')
  await expect(left).toBeVisible()
  await query.press('ArrowUp')
  await query.press('ArrowDown')
  await expect(left).toHaveAttribute('aria-selected', 'true')
  await nextLayout()
  await expect(left).toHaveCount(0)
  await expect(query).not.toHaveAttribute('aria-activedescendant')
  await nextLayout()
  await nextLayout()
  await expect(left).toBeVisible()
  await expect(page.getByRole('option', { selected: true })).toHaveCount(0)
  await query.press('Enter')
  await expect(query).toBeFocused()
  await query.fill('Left Half ')
  await expect(left).toHaveAttribute('aria-selected', 'true')
})
