import { expect, test, type Page } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build, preview, type Plugin, type PreviewServer } from 'vite'
import { LayoutMode } from '../../src/wm/core'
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
