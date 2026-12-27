import { expect, type Page } from '@playwright/test'
import { canvasDigest, windowFrame, type CanvasDigest, type loadDesktopModule } from './desktop'

export const MIN_NON_BLACK_PIXELS = 100
export const FRAME_POLL_TIMEOUT_MS = 60_000
type Desktop = Awaited<ReturnType<typeof loadDesktopModule>>

/** The WM owns the bar. Each presentation chooses how to draw the title inside it. */
export function waylandWindow(page: Page, title: string) {
  return page.locator('.wayland-window', {
    has: page.locator('.wos-win-bar').getByText(title, { exact: true }),
  })
}

export async function windowIdOf(page: Page, title: string): Promise<string> {
  const id = await waylandWindow(page, title).getAttribute('data-window-id')
  if (!id) throw new Error(`No live Wayland window for ${title}`)
  return id
}

export async function canvasSelectorOf(page: Page, title: string): Promise<string> {
  const id = await windowIdOf(page, title)
  return `.wayland-window[data-window-id="${id}"] .wayland-canvas`
}

/** A floating terminal can cover the entire client, including its title bar. */
export async function focusByChord(page: Page, desktop: Desktop, targetId: string): Promise<void> {
  const snapshot = await desktop.evaluate((d) => d.desktopSnapshot())
  let focused = snapshot.focusedId
  for (let step = 0; step < snapshot.windowIds.length; step++) {
    if (focused === targetId) break
    await page.keyboard.press('Alt+Shift+L')
    focused = await desktop.evaluate((d) => d.desktopSnapshot().focusedId)
  }
  expect(focused).toBe(targetId)
  await expect(windowFrame(page, targetId)).toContainClass('is-focused')
}

export async function closeWaylandByTitle(
  page: Page,
  title: string,
  desktop?: Desktop,
): Promise<void> {
  const id = await windowIdOf(page, title)
  if (desktop) await focusByChord(page, desktop, id)
  const frame = windowFrame(page, id)
  await frame.getByRole('button', { name: 'Close window', exact: true }).click()
  await expect(frame).toHaveCount(0, { timeout: FRAME_POLL_TIMEOUT_MS })
  await expect(waylandWindow(page, title)).toHaveCount(0)
}

export async function waitNonBlankDigest(
  page: Page,
  canvasSelector: string,
): Promise<CanvasDigest> {
  let latest: CanvasDigest = { width: 0, height: 0, nonBlack: 0, hash: 0 }
  await expect
    .poll(
      async () => {
        const digest = await canvasDigest(page, canvasSelector)
        if (digest.nonBlack <= MIN_NON_BLACK_PIXELS) return false
        latest = digest
        return true
      },
      { timeout: FRAME_POLL_TIMEOUT_MS },
    )
    .toBe(true)
  return latest
}

/** A resize alone must never count as animation. */
export async function expectAnimatedAdvance(page: Page, canvasSelector: string): Promise<number> {
  let baseline = await waitNonBlankDigest(page, canvasSelector)
  let after = baseline.hash
  await expect
    .poll(
      async () => {
        const digest = await canvasDigest(page, canvasSelector)
        if (digest.nonBlack <= MIN_NON_BLACK_PIXELS) return false
        if (digest.width !== baseline.width || digest.height !== baseline.height) {
          baseline = digest
          return false
        }
        if (digest.hash === baseline.hash) return false
        after = digest.hash
        return true
      },
      { timeout: FRAME_POLL_TIMEOUT_MS },
    )
    .toBe(true)
  return after
}
