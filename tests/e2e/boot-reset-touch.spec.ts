import { expect, type Page } from '@playwright/test'
import { META_PREFIX, PageLoad } from '../../scripts/update-contract'
import { entry } from './boot-assets'
import { repeatResetEdge } from './boot-layout'
import { navigate } from './navigation'
import { BOOT_TIMEOUT_MS, test, WorkspaceProfile } from './workspace'

test.use({ hasTouch: true, workspaceProfile: WorkspaceProfile.Cold })

const CONTACT_RADIUS = 12

/** The cold fixture owns a disposable profile. Refuse any populated or remote workspace. */
async function expectEmptyWorkspace(page: Page) {
  expect(['127.0.0.1', 'localhost', '[::1]']).toContain(new URL(page.url()).hostname)
  const empty = await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory()
    return (await root.keys().next()).done
  })
  expect(empty).toBe(true)
}

/** Chromium can move a click from the original contact onto a nearby control. */
async function checkContact(page: Page, chromium: boolean) {
  const cdp = chromium ? await page.context().newCDPSession(page) : undefined
  const tap = async (x: number, y: number) => {
    if (!cdp) return page.touchscreen.tap(x, y)
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x, y, radiusX: CONTACT_RADIUS, radiusY: CONTACT_RADIUS }],
    })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  }
  try {
    await repeatResetEdge(page, tap)
    const confirm = page.getByRole('button', { name: /^Reset \/home\/user$/i })
    const box = (await confirm.boundingBox())!
    expect(box.height).toBeGreaterThanOrEqual(45)
    await tap(box.x + box.width / 2, box.y - 3)
    await expect(confirm).toBeEnabled()
  } finally {
    await cdp?.detach()
  }
}

for (const viewport of [
  { width: 667, height: 250 },
  { width: 320, height: 220 },
]) {
  test(`only a direct touch confirms Reset at ${viewport.width}×${viewport.height}`, async ({
    browserName,
    page,
  }) => {
    const session = entry(PageLoad.Session)
    let allowSession = false
    let loads = 0
    await page.route('**' + session, (route) => {
      loads++
      return allowSession ? route.continue() : route.abort()
    })
    await page.setViewportSize(viewport)
    await navigate(page, '/?boot=menu')
    const files = page.locator(`meta[name="${META_PREFIX}${PageLoad.Session}"]`)
    expect((await files.getAttribute('content'))?.split(' ')[0]).toBe(session)
    await expectEmptyWorkspace(page)
    await checkContact(page, browserName === 'chromium')
    expect(loads).toBe(0)

    allowSession = true
    await page.getByRole('button', { name: /^Reset \/home\/user$/i }).tap()
    await expect(page.locator('#bootloader')).toContainText('OK: /home/user reset.', {
      timeout: BOOT_TIMEOUT_MS,
    })
    expect(loads).toBe(1)
  })
}
