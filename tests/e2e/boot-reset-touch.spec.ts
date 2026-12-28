import { expect, type Page } from '@playwright/test'
import { PageLoad } from '../../scripts/update-contract'
import { entry } from './boot-assets'
import { repeatResetEdge } from './boot-layout'
import { navigate } from './navigation'
import { test, WorkspaceProfile } from './workspace'

test.use({ hasTouch: true, workspaceProfile: WorkspaceProfile.Cold })

const CONTACT_RADIUS = 12
const SESSION = `
  export const session = {
    state: { phase: 'closed' },
    async resetOfflineHome() {
      await window.recordReset()
      return { kind: 'reset', state: this.state }
    }
  }
`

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
    let loads = 0
    let resets = 0
    await page.exposeFunction('recordReset', () => resets++)
    await page.route('**' + entry(PageLoad.Session), (route) => {
      loads++
      return route.fulfill({ contentType: 'text/javascript', body: SESSION })
    })
    await page.setViewportSize(viewport)
    await navigate(page, '/?boot=menu')
    await checkContact(page, browserName === 'chromium')
    expect({ loads, resets }).toEqual({ loads: 0, resets: 0 })

    await page.getByRole('button', { name: /^Reset \/home\/user$/i }).tap()
    await expect(page.locator('#bootloader')).toContainText('OK: /home/user reset.')
    expect({ loads, resets }).toEqual({ loads: 1, resets: 1 })
  })
}
