import { expect, type CDPSession, type Page } from '@playwright/test'
import { TITLE_HEIGHT } from '../../src/desktop/contracts'
import { rectOf, windowFrame } from './desktop'

interface Point {
  readonly x: number
  readonly y: number
}

/** Clear of the three window controls at the left of the title bar. */
export const GRIP = { x: 90, y: TITLE_HEIGHT / 2 }

export const held = (page: Page) => page.locator('.wos-win.is-held')
export const hint = (page: Page) => page.locator('.wos-wm-hint.is-shown')
export const outline = (page: Page) => page.locator('.wos-wm-outline')

/** Takes window `id` by its title bar with the mouse, which is `dx` px further on after that. */
export async function take(page: Page, id: string, dx = 20) {
  const { x, y } = await rectOf(page, id)
  const from = { x: x + GRIP.x, y: y + GRIP.y }
  const bar = windowFrame(page, id).locator('.wos-win-bar')
  const clear = await bar.evaluate((title, at) => {
    const hit = title.ownerDocument.elementFromPoint(at.x, at.y)
    return title.contains(hit) && !hit?.closest('button')
  }, from)
  expect(clear, `The drag must start on the title bar of ${id}, clear of its buttons`).toBe(true)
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

/**
 * Lets the page run one animation frame after it loses pointer capture, and holds the later ones
 * until the release. How long the test takes to send the release then makes no difference.
 */
function holdFramesUntilRelease(page: Page) {
  return page.evaluateHandle(() => {
    const request = window.requestAnimationFrame
    const cancel = window.cancelAnimationFrame
    const firstFrame = Promise.withResolvers<void>()
    const frames = new Map<number, FrameRequestCallback>()
    let nextId = -1
    const hold = () => {
      window.requestAnimationFrame = (callback) => {
        const id = nextId--
        frames.set(id, callback)
        return id
      }
      window.cancelAnimationFrame = (id) => {
        if (!frames.delete(id)) cancel.call(window, id)
      }
      firstFrame.resolve()
    }
    const resume = () => {
      window.requestAnimationFrame = request
      window.cancelAnimationFrame = cancel
      for (const callback of frames.values()) request.call(window, callback)
    }
    const once = { capture: true, once: true }
    window.addEventListener('lostpointercapture', () => request.call(window, hold), once)
    window.addEventListener('pointerup', resume, once)
    return { firstFrame: firstFrame.promise }
  })
}

/**
 * Releases the mouse the way Chromium can: a move with no buttons takes the capture away, and the
 * release comes one frame later.
 */
export async function releaseAfterCaptureLoss(
  page: Page,
  session: CDPSession,
  { move, release }: { readonly move: Point; readonly release: Point },
): Promise<void> {
  const frames = await holdFramesUntilRelease(page)
  await session.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    button: 'none',
    buttons: 0,
    ...move,
  })
  await frames.evaluate(({ firstFrame }) => firstFrame)
  await session.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    button: 'left',
    buttons: 0,
    ...release,
    clickCount: 1,
  })
}
