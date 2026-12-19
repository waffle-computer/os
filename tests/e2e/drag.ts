import { expect, type Page } from '@playwright/test'
import { LayoutConst } from '../../src/wm'
import { rectOf } from './desktop'

/** Where a test takes a title bar, from the window's top left corner. */
export const GRIP = { x: 60, y: LayoutConst.TitleBarHeightPx / 2 }

export const held = (page: Page) => page.locator('.wos-win.is-held')
export const hint = (page: Page) => page.locator('.wos-wm-hint.is-shown')
export const outline = (page: Page) => page.locator('.wos-wm-outline')

/** Takes window `id` by its title bar with the mouse, which is `dx` px further on after that. */
export async function take(page: Page, id: string, dx = 20) {
  const { x, y } = await rectOf(page, id)
  const from = { x: x + GRIP.x, y: y + GRIP.y }
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(from.x + dx, from.y, { steps: 4 })
  await expect(held(page)).toHaveAttribute('data-window-id', id)
  return from
}

/** No trace of a drag is left. */
export async function expectNoDrag(page: Page): Promise<void> {
  await expect(held(page)).toHaveCount(0)
  await expect(outline(page)).toHaveCount(0)
  await expect(page.locator('.wos-wm-hint')).toHaveCount(0)
  await expect(page.locator('.wos-win.is-landing')).toHaveCount(0)
}
