import { expect, type Page } from '@playwright/test'
import { TITLE_HEIGHT } from '../../src/desktop/contracts'
import { installBinary, submit } from './console'
import { rectOf } from './desktop'
import { buildWaylandResizableGuestWasm } from './wayland-resizable'

const CLIENT = '/home/user/wl-resizable'

/** Opens a client that draws whatever size it is asked for, and returns its window's id. */
export async function openClient(page: Page, titleHeight = TITLE_HEIGHT): Promise<string> {
  await installBinary(page, CLIENT, await buildWaylandResizableGuestWasm())
  await submit(page, CLIENT)
  await expect(page.locator('.wayland-window')).toBeVisible()
  const id = (await page.locator('.wayland-window').getAttribute('data-window-id'))!
  await expectClientFills(page, id, titleHeight)
  return id
}

/** The size the client's own canvas is drawn at, which only its answer to a configure changes. */
export async function clientSize(page: Page): Promise<{ width: number; height: number }> {
  const box = (await page.locator('.wayland-canvas').boundingBox())!
  return { width: Math.round(box.width), height: Math.round(box.height) }
}

/** The client has drawn itself at the size of its window, title bar aside. */
export async function expectClientFills(
  page: Page,
  id: string,
  titleHeight = TITLE_HEIGHT,
): Promise<void> {
  await expect
    .poll(async () => {
      const [frame, client] = [await rectOf(page, id), await clientSize(page)]
      return { width: frame.width - client.width, height: frame.height - client.height }
    })
    .toEqual({ width: 0, height: titleHeight })
}
