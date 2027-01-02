import { expect, test, type Locator, type Page } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build, preview, type Plugin, type PreviewServer } from 'vite'
import { LayoutMode } from '../../src/wm/core'
import { rendered } from './console'
import { GRIP } from './drag'
import { navigate } from './navigation'
import { pickerCases } from './composition-picker'
import { runOnceAcrossWorkers } from './warm-coordinator'
import { SEED_DIR_ENV } from './warm-profile'
import { typeLikeAMac } from '../mac-keyboard'

const SWITCH = 'tests/consumers/switch.html'
const TABS = 'tests/consumers/tabs.html'
const HOST = '127.0.0.1'
const BUILD_TIMEOUT_MS = 60_000
let ownedOutDir: string | undefined
let server: PreviewServer

/** Walk the built tabs entry, including shared and dynamically imported chunks. */
const checkTabs: Plugin = {
  name: 'check-tabs',
  generateBundle(_, bundle) {
    const tabs = Object.values(bundle).find(
      (file) => file.type === 'chunk' && file.facadeModuleId === resolve(TABS),
    )
    if (!tabs) throw new Error('Missing tabs consumer')
    const pending = new Set([tabs.fileName])
    for (const chunk of pending) {
      const file = bundle[chunk]
      if (file?.type !== 'chunk') throw new Error(`Missing chunk ${chunk}`)
      for (const name of file.imports.concat(file.dynamicImports)) pending.add(name)
      for (const id of file.moduleIds) {
        if (!id.includes('/src/')) continue
        expect(id).toMatch(/\/src\/wm\/(core\.ts|contract\.ts|engine\/)/)
      }
      expect(file.viteMetadata?.importedCss.size ?? 0).toBe(0)
    }
  },
}

async function buildConsumers(outDir: string): Promise<void> {
  await build({
    // These independent consumers have no OS startup graph for update recovery.
    configFile: false,
    logLevel: 'error',
    build: { outDir, rolldownOptions: { input: [resolve(SWITCH), resolve(TABS)] } },
    plugins: [checkTabs],
  })
}

async function prepareConsumers(): Promise<string> {
  const seedRoot = process.env[SEED_DIR_ENV]
  if (!seedRoot) {
    ownedOutDir = await mkdtemp(join(tmpdir(), 'wm-consumer-'))
    await buildConsumers(ownedOutDir)
    return ownedOutDir
  }
  const outDir = join(seedRoot, 'wm-consumer')
  await runOnceAcrossWorkers(outDir, BUILD_TIMEOUT_MS, (stageDir) => buildConsumers(stageDir))
  return outDir
}

test.beforeAll(async () => {
  const outDir = await prepareConsumers()
  server = await preview({
    logLevel: 'error',
    build: { outDir },
    preview: { host: HOST, port: 0 },
  })
})

test.afterAll(async () => {
  try {
    await server?.close()
  } finally {
    if (ownedOutDir) await rm(ownedOutDir, { recursive: true, force: true })
  }
})

function button(page: Page, name: string) {
  return page.getByRole('button', { name, exact: true })
}

async function useTabs(page: Page) {
  const article = page.getByRole('article')
  await expect(article).toHaveText('Tools')
  await button(page, 'Notes').click()
  await expect(article).toHaveText('Notes')
  await button(page, 'Tile').click()
  await expect(page.getByLabel('Layout')).toHaveText(LayoutMode.Tiling)
}

test('the tabs consumer runs without the stock presentation', async ({ page }) => {
  await navigate(page, new URL(TABS, server.resolvedUrls!.local[0]).href)
  await useTabs(page)
})

test('stock windows, tabs and a phone share the engine and mounts until abort', async ({
  page,
}) => {
  const errors: Error[] = []
  page.on('pageerror', (error) => errors.push(error))
  await navigate(page, new URL(SWITCH, server.resolvedUrls!.local[0]).href)
  const articles = page.getByRole('article')
  await expect(articles).toHaveCount(2)
  const notes = await articles.filter({ hasText: 'Notes' }).elementHandle()
  const requests = page.getByLabel('Terminal requests')
  await page.keyboard.press('Alt+Shift+Enter')
  await expect(requests).toHaveText('1')
  await button(page, 'Tabs').click()
  await useTabs(page)
  expect(await notes!.evaluate((node) => node.isConnected)).toBe(true)
  await page.keyboard.press('Alt+Shift+Enter')
  await expect(requests).toHaveText('1')
  await button(page, 'Phone').click()
  await expect(articles).toHaveText('Notes')
  expect(await notes!.evaluate((node) => node.isConnected)).toBe(true)
  await button(page, 'Picker').click()
  const picker = page.getByRole('group', { name: 'Open windows' })
  await expect(picker).toBeVisible()
  await expect(picker.getByRole('button', { name: 'Notes' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(picker).toBeHidden()
  await button(page, 'Picker').click()
  await expect(picker).toBeVisible()
  await button(page, 'Detach').click()
  await expect(page.getByRole('main')).toBeEmpty()
  expect(await notes!.evaluate((node) => node.parentElement)).toBeNull()
  await page.keyboard.press('Alt+Shift+Enter')
  await expect(requests).toHaveText('1')
  await button(page, 'Phone').click()
  await expect(articles).toHaveText('Notes')
  await expect(picker).toBeHidden()
  await page.keyboard.press('Alt+Shift+Enter')
  await expect(requests).toHaveText('2')
  expect(errors).toEqual([])
})

test('a 44 px title stays above the same mount when the view is replaced', async ({ page }) => {
  await navigate(page, new URL(SWITCH, server.resolvedUrls!.local[0]).href)
  const client = page.getByRole('article').filter({ hasText: 'Tools' })
  const original = await client.elementHandle()
  const stage = page.getByRole('main')
  const check = async (height: number) => {
    await expect
      .poll(async () => {
        const area = await stage.boundingBox()
        const box = await client.boundingBox()
        return area && box && box.y - area.y
      })
      .toBe(height)
    await button(page, 'Locate').click()
    const box = (await client.boundingBox())!
    await expect(page.getByLabel('Client origin')).toHaveText(`${box.x}, ${box.y}`)
    expect(await original.evaluate((node) => node.isConnected)).toBe(true)
  }

  await page
    .getByRole('button', { name: /^Maximize/ })
    .last()
    .click()
  await check(44)
  await stage.evaluate((el) => {
    el.style.marginTop = '31px'
  })
  await button(page, 'Rebind').click()
  await check(44)
  await button(page, 'Mixed').click()
  await check(44)
  await button(page, 'Custom').click()
  await check(44)
  await button(page, 'Phone').click()
  await check(0)
})

test('a retained button accepts fresh mouse and keyboard activation after a mid-press swap', async ({
  page,
}) => {
  await navigate(page, new URL(SWITCH, server.resolvedUrls!.local[0]).href)
  await button(page, 'Custom').click()
  const maximize = page.getByRole('button', { name: /^Maximize/ })
  const restore = page.getByRole('button', { name: /^Restore/ })
  await expect(maximize).toHaveCount(2)
  const held = await maximize.last().elementHandle()
  await maximize.last().hover()
  await page.mouse.down()
  await button(page, 'Rebind').evaluate((node: HTMLButtonElement) => node.click())
  await page.mouse.up()
  await rendered(page)
  expect(await held!.evaluate((node) => node.isConnected)).toBe(true)
  expect(await held!.getAttribute('aria-pressed')).toBe('false')
  await maximize.last().press('Enter')
  await expect(restore).toHaveCount(1)
  await restore.press('Space')
  await expect(maximize).toHaveCount(2)
  await maximize.last().click()
  await expect(restore).toHaveCount(1)
})

test.describe('on a touchscreen', () => {
  test.use({ hasTouch: true })

  test('the first tap after replacing the presentation must start in it', async ({ page }) => {
    await navigate(page, new URL(SWITCH, server.resolvedUrls!.local[0]).href)
    await button(page, 'Custom').click()
    const maximize = page.getByRole('button', { name: /^Maximize/ }).last()
    const rebind = await button(page, 'Rebind').elementHandle()
    await maximize.evaluate((node, replace) => {
      node.addEventListener('pointerdown', () => (replace as HTMLButtonElement).click(), {
        once: true,
      })
    }, rebind)
    await maximize.tap()
    await rendered(page)
    await expect(page.getByRole('button', { name: /^Maximize/ })).toHaveCount(2)
    await maximize.tap()
    await expect(page.getByRole('button', { name: /^Restore/ })).toHaveCount(1)
  })
})

async function rebindDuringCapture(page: Page, during: string) {
  const replace = await button(page, 'Rebind').elementHandle()
  await page.getByRole('main').evaluate(
    (root, { during, replace }) => {
      const second = during === 'second press'
      const click = during === 'first title click' ? 'click' : during
      const type = second ? 'pointerdown' : click
      let remaining = second ? 2 : 1
      const change = () => {
        if (--remaining) return
        root.removeEventListener(type, change, true)
        ;(replace as HTMLButtonElement).click()
        root.dataset.swapped = during
      }
      root.addEventListener(type, change, true)
    },
    { during, replace },
  )
}

for (const during of ['click', 'first title click', 'second press', 'dblclick']) {
  test(`a capture-phase swap during ${during} leaves the next presentation alone`, async ({
    page,
  }) => {
    await navigate(page, new URL(SWITCH, server.resolvedUrls!.local[0]).href)
    const stage = page.getByRole('main')
    await button(page, 'Custom').click()
    const maximize = page.getByRole('button', { name: /^Maximize/ })
    const title = page.getByTestId('title-Tools')
    const held = await (during === 'click' ? maximize.last() : title).elementHandle()
    await rebindDuringCapture(page, during)
    if (during === 'click') await maximize.last().click()
    else await title.dblclick()
    await expect(stage).toHaveAttribute('data-swapped', during)
    expect(await held.evaluate((el) => el.isConnected)).toBe(true)
    await rendered(page)
    expect(await maximize.count()).toBe(2)
    if (during === 'click') await maximize.last().click()
    else await title.dblclick()
    const restore = page.getByRole('button', { name: /^Restore/ })
    await expect(restore).toHaveCount(1)
    await restore.press('Enter')
    await expect(maximize).toHaveCount(2)
  })
}

// WebKit on macOS needs Option to include buttons in keyboard navigation.
function tabToButton(browserName: string) {
  return browserName === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab'
}

function windowAt(control: Locator, across = 0.5) {
  return control.evaluate((element, fraction) => {
    const { x, y, width, height } = element.getBoundingClientRect()
    const hit = document.elementFromPoint(x + width * fraction, y + height / 2)
    return hit?.closest<HTMLElement>('[data-window-id]')?.dataset.windowId
  }, across)
}

async function closeRevealedNotes(page: Page, left: string[]) {
  const close = page.locator('[data-window-id="Notes"] .wos-win-close')
  await expect(close).toBeFocused()
  expect(await page.getByLabel('Selected window').textContent()).toBe('Notes')
  await expect.poll(() => windowAt(close)).toBe('Notes')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('article')).toHaveText(left)
}

/** Drags a floating window by its title until its corner is at `to` on the page. */
async function dragWindow(page: Page, id: string, to: { x: number; y: number }) {
  const frame = page.locator(`[data-window-id="${id}"]`)
  const from = (await frame.boundingBox())!
  await page.mouse.move(from.x + GRIP.x, from.y + GRIP.y)
  await page.mouse.down()
  await page.mouse.move(to.x + GRIP.x, to.y + GRIP.y + 20, { steps: 4 })
  await page.mouse.move(to.x + GRIP.x, to.y + GRIP.y)
  await page.mouse.up()
  await expect.poll(() => frame.boundingBox()).toMatchObject(to)
}

test.describe('frame parts', () => {
  test.use({ viewport: { width: 1400, height: 900 }, reducedMotion: 'reduce' })
  test.beforeEach(async ({ page }) => {
    await typeLikeAMac(page.context())
    await navigate(page, new URL(SWITCH, server.resolvedUrls!.local[0]).href)
    await expect(page.getByRole('article')).toHaveCount(2)
  })

  test('Tab reveals the covered title before Enter can close its window', async ({
    page,
    browserName,
  }) => {
    const tab = tabToButton(browserName)
    const notes = page.locator('[data-window-id="Notes"]')
    // The host hands focus to a newly selected client's input.
    await notes.getByRole('article').evaluate((el) => el.append(document.createElement('input')))
    await page.locator('[data-window-id="Tools"] .wos-win-max').click()
    await expect(notes).toHaveCSS('opacity', '0')

    await button(page, 'Rebind').press(tab)
    await expect(notes.locator('.wos-win-fullscreen')).toBeFocused()
    await expect(notes).toHaveCSS('opacity', '1')
    await page.keyboard.press(tab)
    await page.keyboard.press(tab)
    await expect(notes.locator('.wos-win-close')).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('article')).toHaveText(['Tools'])
  })

  test('Tab raises a floating window only when its next button is covered', async ({
    page,
    browserName,
  }) => {
    const tab = tabToButton(browserName)
    const notes = page.locator('[data-window-id="Notes"]')
    const tools = page.locator('[data-window-id="Tools"]')
    const selected = page.getByLabel('Selected window')
    const maximize = notes.locator('.wos-win-max')
    const close = notes.locator('.wos-win-close')
    await notes.getByRole('article').evaluate((el) => el.append(document.createElement('input')))

    // Extend Tools past Close, then pull its top left corner across part of Maximize.
    for (let i = 0; i < 5; i++) await page.keyboard.press('Alt+Shift+Equal')
    const box = (await maximize.boundingBox())!
    const grip = (await tools.locator('.wos-resize-nw').boundingBox())!
    await page.mouse.move(grip.x + 3, grip.y + 3)
    await page.mouse.down()
    await page.mouse.move(box.x + 8, box.y - 48, { steps: 4 })
    await page.mouse.up()
    await expect.poll(() => windowAt(maximize)).toBe('Tools')
    expect(await windowAt(maximize, 0.1)).toBe('Notes')
    expect(await windowAt(close)).toBe('Tools')
    await expect(notes).toHaveCSS('opacity', '1')

    await button(page, 'Rebind').press(tab)
    await expect(notes.locator('.wos-win-fullscreen')).toBeFocused()
    await page.keyboard.press(tab)
    await expect(maximize).toBeFocused()
    await expect(selected).toHaveText('Tools')
    await page.keyboard.press(tab)
    await closeRevealedNotes(page, ['Tools'])
  })

  test('Tab raises a floating window whose next button two others cover together', async ({
    page,
    browserName,
  }) => {
    const back = `Shift+${tabToButton(browserName)}`
    await navigate(page, new URL(`${SWITCH}?window=Files`, server.resolvedUrls!.local[0]).href)
    await expect(page.getByRole('article')).toHaveCount(3)
    const close = page.locator('[data-window-id="Notes"] .wos-win-close')
    const tools = page.locator('[data-window-id="Tools"]')
    const selected = page.getByLabel('Selected window')
    const box = (await close.boundingBox())!
    const middle = box.x + box.width / 2
    const top = box.y - 60
    const { width } = (await tools.boundingBox())!

    // Files covers the right half. Tools leaves a gap in the left one, then closes it.
    await dragWindow(page, 'Files', { x: middle, y: top })
    await dragWindow(page, 'Tools', { x: middle - 6 - width, y: top })
    expect(await windowAt(close)).toBe('Files')
    expect(await windowAt(close, 0.1)).toBe('Tools')
    expect(await windowAt(close, 0.4)).toBe('Notes')
    await tools.locator('.wos-win-fullscreen').press(back)
    await expect(close).toBeFocused()
    await expect(selected).toHaveText('Tools')

    await dragWindow(page, 'Tools', { x: middle - width, y: top })
    expect(await windowAt(close, 0.4)).toBe('Tools')
    await tools.locator('.wos-win-fullscreen').press(back)
    await closeRevealedNotes(page, ['Tools', 'Files'])
  })

  test('Tab keeps a full screen window aligned on the pinned strip', async ({
    page,
    browserName,
  }) => {
    await page.keyboard.press('Alt+Shift+Space')
    await page.keyboard.press('Alt+Shift+Equal')
    await page.keyboard.press('Alt+Shift+Equal')
    const tools = page.locator('[data-window-id="Tools"]')
    await tools.locator('.wos-win-fullscreen').click()
    const strip = page.locator('.wos-wm')
    await expect(strip).toHaveAttribute('data-wm-scroll', 'pinned')
    expect(await strip.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0)

    await button(page, 'Rebind').press(tabToButton(browserName))
    await expect(page.getByLabel('Selected window')).toHaveText('Notes')
    await expect.poll(() => tools.boundingBox()).toEqual(await strip.boundingBox())
    await page.keyboard.press('Alt+Shift+KeyQ')
    await expect(page.getByRole('article')).toHaveText(['Tools'])
  })

  test('a mixed title and its replacement keep controls native and shortcuts local', async ({
    page,
  }) => {
    const selected = page.getByLabel('Selected window')
    const outside = page.getByLabel('Other application')
    const article = page.getByRole('article').filter({ hasText: 'Tools' })
    const mount = await article.elementHandle()
    const start = await article.boundingBox()
    const requests = page.getByLabel('Terminal requests')
    const field = page.getByLabel('Edit Tools')
    const counter = button(page, 'Count Tools')
    const total = page.getByLabel('Total Tools')
    for (const mode of ['Mixed', 'Custom']) {
      await button(page, mode).click()
      await expect(page.getByTestId('title-Notes')).toHaveCount(mode === 'Mixed' ? 0 : 1)
      expect(await mount!.evaluate((node) => node.isConnected)).toBe(true)
      expect(await article.boundingBox()).toEqual(start)
      await counter.getByText('+').click()
      await expect(total).toHaveText('1')
      await counter.focus()
      await page.keyboard.press('Enter')
      await expect(total).toHaveText('2')
      await page.keyboard.press('Space')
      await expect(total).toHaveText('3')
      await page.keyboard.press('F8')
      await expect(total).toHaveText('4')
      await field.click()
      await page.keyboard.type('draft')
      await page.keyboard.press('F8')
      await expect(field).toHaveValue('draft')
      await expect(total).toHaveText('4')
      await expect(selected).toHaveText('Tools')
      await outside.click()
      await page.keyboard.press('Alt+Shift+Enter')
      await page.keyboard.type('x')
      await expect(outside).toBeFocused()
      await expect(requests).toHaveText('')
    }
    await expect(outside).toHaveValue('xx')
    const old = await counter.elementHandle()
    await button(page, 'Stock').click()
    await expect(counter).toHaveCount(0)
    expect(await old!.evaluate((node) => node.isConnected)).toBe(false)
    await page.keyboard.press('Alt+Shift+Enter')
    await expect(requests).toHaveText('1')
    await button(page, 'Tabs').click()
    await expect(page.getByRole('article')).toHaveText('Tools')
    await button(page, 'Custom').click()
    await expect(counter).toBeVisible()
    await button(page, 'Detach').click()
    await button(page, 'Mixed').click()
    await expect(total).toHaveText('0')
    expect(await mount!.evaluate((node) => node.isConnected)).toBe(true)
  })

  test('two counters sharing a command only accept their own shortcut', async ({ page }) => {
    await button(page, 'Custom').click()
    const tools = button(page, 'Count Tools')
    const notes = button(page, 'Count Notes')
    await tools.press('F9')
    await tools.press('F8')
    await notes.press('F8')
    await notes.press('F9')
    expect(await page.getByLabel('Total Tools').textContent()).toBe('1')
    expect(await page.getByLabel('Total Notes').textContent()).toBe('1')
  })

  test('a retained host control ignores the click admitted before a capture swap', async ({
    page,
  }) => {
    await button(page, 'Custom').click()
    const counter = button(page, 'Count Tools')
    const held = await counter.elementHandle()
    const total = page.getByLabel('Total Tools')
    await rebindDuringCapture(page, 'click')
    await counter.getByText('+').click()
    await expect(page.getByRole('main')).toHaveAttribute('data-swapped', 'click')
    await rendered(page)
    expect(await held.evaluate((el) => el.isConnected)).toBe(true)
    expect(await total.textContent()).toBe('0')
    await counter.getByText('+').click()
    await expect(total).toHaveText('1')
    await counter.press('Enter')
    await expect(total).toHaveText('2')
  })

  test('a host control can hold focus on a background title without raising its window', async ({
    page,
  }) => {
    await button(page, 'Custom').click()
    await page.keyboard.press('Alt+Shift+Space')
    await page.keyboard.press('Alt+Shift+Space')
    const title = page.getByTestId('title-Notes')
    const first = await title.elementHandle()
    const selected = page.getByLabel('Selected window')
    await expect(selected).toHaveText('Tools')
    const input = page.getByLabel('Edit Notes')
    await input.click()
    await page.keyboard.type('remember me')
    await expect(input).toBeFocused()
    await expect(selected).toHaveText('Tools')
    await title.click()
    await expect(selected).toHaveText('Notes')
    await expect(page.getByTestId('title-Tools')).toBeVisible()
    expect(await first!.evaluate((element) => element.isConnected)).toBe(true)
    await expect(input).toHaveValue('remember me')
    await button(page, 'Menu').click()
    await page.getByTestId('title-Tools').click()
    await expect(button(page, 'Menu item')).toBeHidden()
    await expect(selected).toHaveText('Tools')
  })

  test('nested titles, edges and controls move, resize, fill and close only their window', async ({
    page,
  }) => {
    await button(page, 'Custom').click()
    const title = page.getByTestId('title-Tools')
    const bar = page.getByRole('article').filter({ hasText: 'Tools' })
    const start = (await bar.boundingBox())!
    const from = (await title.boundingBox())!
    const x = Math.round(from.x + from.width / 2)
    const y = Math.round(from.y + from.height / 2)
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 80, y + 50, { steps: 4 })
    await page.mouse.up()
    await expect(page.getByText('Tools moved', { exact: true })).toHaveCount(1)
    const moved = (await bar.boundingBox())!
    expect(moved.x - start.x).toBe(80)
    expect(moved.y - start.y).toBe(50)
    const edge = page.getByTestId('right-Tools')
    const box = (await edge.boundingBox())!
    await page.mouse.move(box.x + 2, box.y + 80)
    await page.mouse.down()
    await page.mouse.move(box.x + 42, box.y + 96, { steps: 4 })
    await page.mouse.up()
    await expect.poll(() => bar.boundingBox()).toEqual({ ...moved, width: moved.width + 40 })

    const fill = page.getByRole('button', { name: /^(Maximize|Restore) Tools$/ })
    await title.dblclick()
    await expect(fill).toHaveAttribute('aria-pressed', 'true')
    await expect(edge).toBeHidden()
    await fill.getByText('□').click()
    await expect(fill).toHaveAttribute('aria-pressed', 'false')
    await expect(edge).toBeVisible()
    const right = (await edge.boundingBox())!
    await page.mouse.move(right.x + 3, right.y + 60)
    await page.mouse.down()
    await page.mouse.move(moved.x + 90, right.y + 60, { steps: 5 })
    await page.mouse.up()
    // At minimum width the close button must still be inside the bar and clear of the grip.
    await button(page, 'Close Tools').getByText('×').click()
    await expect(page.getByRole('article')).toHaveText(['Notes'])
    await expect(page.getByLabel('Selected window')).toHaveText('Notes')
  })

  test('an outside field keeps focus through dismissal and Escape still cancels an owned drag', async ({
    page,
  }) => {
    await button(page, 'Custom').click()
    const menu = button(page, 'Menu item')
    await button(page, 'Menu').click()
    await menu.click()
    await expect(menu).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()
    await button(page, 'Menu').click()
    await page.getByLabel('Other application').click()
    await expect(menu).toBeHidden()
    await expect(page.getByLabel('Other application')).toBeFocused()
    const title = page.getByTestId('title-Tools')
    const start = await title.boundingBox()
    await title.hover()
    await page.mouse.down()
    await page.mouse.move(500, 300, { steps: 4 })
    await page.keyboard.press('Escape')
    await page.mouse.up()
    await expect.poll(() => title.boundingBox()).toEqual(start)
  })

  test('scrolling and tiling use the replacement hint and announce a single drop', async ({
    page,
  }) => {
    await button(page, 'Custom').click()
    const title = page.getByTestId('title-Tools')
    const other = page.getByRole('article').filter({ hasText: 'Notes' })
    const target = page.getByTestId('destination')
    for (const action of ['Move', 'Swap']) {
      await page.keyboard.press('Alt+Shift+Space')
      await expect(page.getByTestId('right-Tools')).toBeHidden()
      const box = (await other.boundingBox())!
      await title.hover()
      await page.mouse.down()
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 })
      await expect(target).toBeVisible()
      await expect(target).toHaveText(action)
      await page.mouse.up()
      await expect(target).toBeHidden()
      const message = action === 'Swap' ? 'Tools swapped with Notes' : 'Tools, 1 of 2'
      await expect(page.getByText(message, { exact: true })).toHaveCount(1)
    }
  })
})

pickerCases(() => new URL(SWITCH, server.resolvedUrls!.local[0]).href)
