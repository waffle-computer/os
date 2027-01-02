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

test('a second Files mount drops a prepared download when its model changes', async ({ page }) => {
  await page.addInitScript(() => Reflect.deleteProperty(window, 'showSaveFilePicker'))
  await page.goto('/files-consumer.html')
  const files = await page.evaluateHandle(() => (window as FilesPage).filesDriver.mountFiles())
  try {
    await page.getByRole('button', { name: 'Actions for notes' }).click()
    await page.getByRole('button', { name: 'Download' }).click()
    const link = page.getByRole('link', { name: 'Save notes' })
    await expect(link).toBeVisible()
    await files.evaluate((client) => client.replace())
    await expect(link).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Actions for notes' })).toHaveCount(0)
  } finally {
    await files.evaluate((client) => client.dispose())
    await files.dispose()
  }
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
    await expect(query).toBeFocused()
    expect(await subscriptions()).toBe(0)
    await query.fill('  ')
    await expect(page.getByRole('option', { name: 'README.md' })).toHaveCount(0)
    expect(await subscriptions()).toBe(0)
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
    await expect(query).toBeFocused()
    expect(await subscriptions()).toBe(0)
    await query.fill('.md')
    await expect.poll(subscriptions).toBe(1)
    await expect(page.getByRole('option', { name: 'added.md' })).toBeVisible()
    await query.clear()
    await expect.poll(subscriptions).toBe(0)
    await expect(page.getByRole('option', { name: 'added.md' })).toHaveCount(0)
    await query.fill('Lock screen')
    await expect.poll(subscriptions).toBe(1)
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
    await query.fill('Close Window')
    await expect.poll(() => home.evaluate((client) => client.active())).toBe(1)
    expect(await home.evaluate((client) => client.create('Close Window.txt'))).toBe(true)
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

test('the window hosting an adopted command list owns its resize observer', async ({ page }) => {
  await page.goto('/files-consumer.html')
  const observed = await page.evaluate(() => (window as FilesPage).filesDriver.observeResults())
  expect(observed).toEqual({ owned: true, disconnected: true })
})

async function openCommands(page: Page) {
  await openDesktop(page)
  await page.getByRole('button', { name: 'Command bar', exact: true }).click()
  const query = page.getByRole('combobox', { name: 'Search commands' })
  await expect(query).toBeFocused()
  return query
}

test('the open command bar follows layout changes without reviving a lost choice', async ({
  page,
}) => {
  const query = await openCommands(page)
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

async function fileResults(page: Page) {
  const query = await openCommands(page)
  await page.addScriptTag({ type: 'module', url: '/files-consumer.tsx' })
  const home = await page.evaluateHandle(() => (window as FilesPage).filesDriver.observeSearch())
  const list = page.getByRole('listbox', { name: 'Results' })
  const selected = list.getByRole('option', { selected: true })
  return {
    query,
    list,
    selected,
    async search() {
      await query.fill('Files')
      await expect
        .poll(async () => {
          const size = Number(await selected.getAttribute('aria-setsize'))
          return size > (await list.getByRole('option').count())
        })
        .toBe(true)
      return Number(await selected.getAttribute('aria-setsize'))
    },
    async insert(name: string) {
      expect(await home.evaluate((client, file) => client.create(file), name)).toBe(true)
    },
    async [Symbol.asyncDispose]() {
      await home.evaluate((client) => client.restore())
      await home.dispose()
    },
  }
}

test('command results keep the active option through wrapping, reordering and scrolling', async ({
  page,
}) => {
  await using results = await fileResults(page)
  const { query, list, selected } = results
  const files = list.getByRole('option', { name: 'Files', exact: true })
  const checkActive = async () => {
    await expect(selected).toBeInViewport({ ratio: 1 })
    await expect(query).toHaveAttribute(
      'aria-activedescendant',
      (await selected.getAttribute('id'))!,
    )
    await expect(query).toBeFocused()
  }
  const size = await results.search()
  await expect(files).toHaveAttribute('aria-posinset', '1')
  await query.press('ArrowUp')
  await expect(selected).toHaveAttribute('aria-posinset', String(size))
  await checkActive()
  const lastId = await selected.getAttribute('id')
  await query.press('ArrowDown')
  await expect(files).toHaveAttribute('aria-selected', 'true')
  await checkActive()

  await query.press('ArrowUp')
  await expect(selected).toHaveAttribute('aria-posinset', String(size))
  await expect(selected).toHaveAttribute('id', lastId!)
  await checkActive()
  const path = await selected.getAttribute('aria-description')
  await results.insert('Files.md')
  await expect(selected).toHaveAttribute('aria-setsize', String(size + 1))
  await expect(selected).toHaveAttribute('aria-description', path!)
  await expect(selected).toHaveAttribute('id', lastId!)
  await checkActive()

  // Start at the new last result, then scroll away before another higher-ranked insertion.
  await query.fill('Files ')
  await query.press('ArrowUp')
  await expect(selected).toHaveAttribute('aria-posinset', String(size + 1))
  await checkActive()
  const pinnedId = await selected.getAttribute('id')
  const pinnedPath = await selected.getAttribute('aria-description')
  await list.evaluate((element) => {
    element.scrollTop = 0
  })
  await expect(files).toBeInViewport({ ratio: 1 })
  await expect(selected).not.toBeInViewport()
  await results.insert('Files.txt')
  await expect(selected).toHaveAttribute('aria-setsize', String(size + 2))
  await expect(selected).not.toHaveAttribute('aria-posinset', String(size + 1))
  await expect(selected).toHaveAttribute('aria-description', pinnedPath!)
  await expect(selected).toHaveAttribute('id', pinnedId!)
  await expect(query).toHaveAttribute('aria-activedescendant', pinnedId!)
  await expect(files).toBeInViewport({ ratio: 1 })
  expect(await list.evaluate((element) => element.scrollTop)).toBe(0)
  await files.hover()
  await expect(files).toHaveAttribute('aria-selected', 'true')
  await files.click()
  await expect(page.getByRole('list', { name: 'Folder contents' })).toBeVisible()
})

test('a narrower command bar keeps the manual scroll position when results move', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await using results = await fileResults(page)
  const { query, list, selected } = results
  const size = await results.search()
  for (let i = 0; i < 20; i++) await query.press('ArrowDown')
  await expect(selected).toHaveAttribute('aria-posinset', '21')
  await expect(selected).toHaveCSS('height', '41px')
  await expect(selected).toBeInViewport({ ratio: 1 })
  const id = await selected.getAttribute('id')
  await page.setViewportSize({ width: 700, height: 720 })
  await expect(selected).toHaveCSS('height', '46px')
  await list.evaluate((element) => {
    element.scrollTop = 400
  })
  await expect(selected).not.toBeInViewport()
  await results.insert('Files.md')
  await expect(selected).toHaveAttribute('aria-setsize', String(size + 1))
  await expect(selected).not.toHaveAttribute('aria-posinset', '21')
  await expect(selected).toHaveAttribute('id', id!)
  await expect(query).toHaveAttribute('aria-activedescendant', id!)
  expect(await list.evaluate((element) => element.scrollTop)).toBe(400)
})

test('the open command bar adds Files when Home connects without changing the chosen app', async ({
  page,
}) => {
  await openDesktop(page)
  await page.addScriptTag({ type: 'module', url: '/files-consumer.tsx' })
  const home = await page.evaluateHandle(() => (window as FilesPage).filesDriver.delayHome())
  const query = page.getByRole('combobox', { name: 'Search commands' })
  const files = page.getByRole('option', { name: 'Files', exact: true })
  const editor = page.getByRole('option', { name: 'Editor', exact: true })
  try {
    await page.getByRole('button', { name: 'Command bar', exact: true }).click()
    await expect(query).toBeFocused()
    await expect(files).toHaveCount(0)
    await query.press('ArrowDown')
    await expect(editor).toHaveAttribute('aria-selected', 'true')
    const editorId = await editor.getAttribute('id')
    await home.evaluate((client) => client.connect())
    await expect(files).toBeVisible()
    await expect(editor).toHaveAttribute('aria-selected', 'true')
    await expect(editor).toHaveAttribute('id', editorId!)
    await expect(query).toHaveAttribute('aria-activedescendant', editorId!)
    await query.fill('notes.md')
    await expect(page.getByRole('option', { name: 'notes.md', exact: true })).toBeVisible()
    await query.press('Escape')
  } finally {
    await home.evaluate((client) => client.restore())
    await home.dispose()
  }
})

test('Enter in the command bar focuses the file preview and Escape returns to the folder', async ({
  page,
}) => {
  const query = await openCommands(page)
  const name = 'README.md'
  await query.fill(name)
  await expect(page.getByRole('option', { name, exact: true, selected: true })).toBeVisible()
  await query.press('Enter')
  const preview = page.getByRole('region', { name, exact: true })
  await expect(preview).toBeFocused()
  await expect(preview.locator('pre')).toContainText('Waffle OS')
  await page.keyboard.press('Escape')
  await expect(preview).toHaveCount(0)
  const folder = page.getByRole('list', { name: 'Folder contents' })
  await expect(folder.getByRole('button', { name, exact: true })).toBeVisible()
})

test('Appearance shows the pending wallpaper without Solid diagnostics', async ({ page }) => {
  await openDesktop(page)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const release = Promise.withResolvers<void>()
  await page.route('**/stills/tokyo-night-1-winding-road.webp', async (route) => {
    await release.promise
    await route.continue()
  })
  const road = button('Winding road')
  try {
    await road.press('Enter')
    await expect(road).toHaveAttribute('aria-busy', 'true')
    await expect(road.getByText('Loading')).toBeVisible()
  } finally {
    release.resolve()
  }
  await expect(road).toHaveAttribute('aria-pressed', 'true')
  await button('All 24 themes').click()
  await button('Nord').click()
  await expect(button('Nord')).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Escape')
  await expect(button('All 24 themes')).toBeFocused()
})

test('the system motion notice follows the open Desktop panel without Solid diagnostics', async ({
  page,
}) => {
  await openDesktop(page)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Desktop', exact: true }).click()
  const toggle = page.getByRole('switch', { name: 'Animate windows' })
  await expect(toggle).not.toBeChecked()
  await toggle.press('Space')
  await expect(toggle).toHaveAccessibleDescription('Reduced motion is on for this device')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await expect(toggle).toHaveAccessibleDescription('')
  await page.getByRole('button', { name: 'Shortcuts', exact: true }).click()
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.getByRole('button', { name: 'Desktop', exact: true }).click()
  await expect(toggle).toHaveAccessibleDescription('Reduced motion is on for this device')
})
