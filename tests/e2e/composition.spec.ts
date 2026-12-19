import { expect, test, type Page } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build, preview, type Plugin, type PreviewServer } from 'vite'
import { LayoutMode } from '../../src/wm/core'
import { rendered } from './console'
import { navigate } from './navigation'

const SWITCH = 'tests/consumers/switch.html'
const TABS = 'tests/consumers/tabs.html'
const HOST = '127.0.0.1'
let outDir: string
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

test.beforeAll(async () => {
  outDir = await mkdtemp(join(tmpdir(), 'wm-consumer-'))
  await build({
    // These independent consumers have no OS startup graph for update recovery.
    configFile: false,
    logLevel: 'error',
    build: { outDir, rolldownOptions: { input: [resolve(SWITCH), resolve(TABS)] } },
    plugins: [checkTabs],
  })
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
    if (outDir) await rm(outDir, { recursive: true, force: true })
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
  await button(page, 'Phone').click()
  await check(0)
})

test('a retained button accepts fresh mouse and keyboard activation after a mid-press swap', async ({
  page,
}) => {
  await navigate(page, new URL(SWITCH, server.resolvedUrls!.local[0]).href)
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
    const maximize = page.getByRole('button', { name: /^Maximize/ })
    const title = stage.getByText('Tools', { exact: true }).first()
    await rebindDuringCapture(page, during)
    if (during === 'click') await maximize.last().click()
    else await title.dblclick()
    await expect(stage).toHaveAttribute('data-swapped', during)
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
