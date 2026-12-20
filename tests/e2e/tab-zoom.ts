import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserType, Page } from '@playwright/test'
import { withPersistentContext, WorkspaceProfile } from './workspace'

interface Tabs {
  query(filter: { active: boolean; currentWindow: boolean }): Promise<{ id: number }[]>
  setZoom(id: number, factor: number): Promise<void>
}

/** Tab zoom changes border rounding, unlike a denser display or a pinch gesture. */
export async function withTabZoom(
  chromium: BrowserType,
  baseURL: string,
  use: (page: Page) => Promise<void>,
) {
  const extension = await mkdtemp(join(tmpdir(), 'wm-zoom-'))
  try {
    const manifest = {
      manifest_version: 3,
      name: 'Tab zoom',
      version: '1.0',
      background: { service_worker: 'zoom.js' },
    }
    await writeFile(join(extension, 'manifest.json'), JSON.stringify(manifest))
    await writeFile(
      join(extension, 'zoom.js'),
      '// The test calls chrome.tabs.setZoom from this worker.',
    )
    const options = {
      baseURL,
      channel: 'chromium',
      viewport: { width: 1280, height: 800 },
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    }
    await withPersistentContext(
      chromium,
      options,
      async (context) => {
        const page = context.pages()[0]!
        await use(page)
      },
      WorkspaceProfile.Warm,
    )
  } finally {
    await rm(extension, { recursive: true, force: true })
  }
}

export async function zoomTab(page: Page, factor: number) {
  const context = page.context()
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'))
  await worker.evaluate(async (zoom) => {
    const { tabs } = Reflect.get(globalThis, 'chrome') as { tabs: Tabs }
    const [tab] = await tabs.query({ active: true, currentWindow: true })
    await tabs.setZoom(tab!.id, zoom)
  }, factor)
  await page.waitForFunction((zoom) => devicePixelRatio === zoom, factor)
}
