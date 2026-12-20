import { expect, type Page } from '@playwright/test'
import { expectRect, FIRST_TERMINAL, rectOf, windowFrame } from './desktop'
import { expectNoDrag, GRIP, held, take } from './drag'

export const preview = (page: Page) => page.locator('.wos-wm-transfer')
type Point = { x: number; y: number }

// Measure the screen point at the intended grip directly. Browser chrome can put the
// viewport somewhere other than window.screenX/Y, even at unit scale.
async function calibrate(page: Page, point: Point) {
  await page.bringToFront()
  const { width, height } = page.viewportSize()!
  const sample = await page.evaluateHandle(({ x, y }) => {
    const result: { screen?: Point } = {}
    function read(event: PointerEvent) {
      if (!event.isTrusted || event.clientX !== x || event.clientY !== y) return
      result.screen = { x: event.screenX, y: event.screenY }
      document.removeEventListener('pointermove', read, true)
    }
    document.addEventListener('pointermove', read, true)
    return result
  }, point)
  await page.mouse.move(12, 12)
  await page.mouse.move(width / 2, height / 2)
  await page.mouse.move(width - 12, height - 12)
  await page.mouse.move(point.x, point.y)
  await expect.poll(() => sample.evaluate((result) => result.screen)).toBeDefined()
  const { screen } = await sample.jsonValue()
  await sample.dispose()
  return screen!
}

async function observeRelease(page: Page) {
  return page.evaluateHandle(() => {
    const result: { screen?: Point } = {}
    function read(event: PointerEvent) {
      if (event.isTrusted) result.screen = { x: event.screenX, y: event.screenY }
    }
    document.addEventListener('pointerup', read, { capture: true, once: true })
    return result
  })
}

/** Drive the source's real capture out of its viewport. No dispatched or replayed releases. */
export async function cross(source: Page, target: Page, grip: Point, cancel = false) {
  const destination = await calibrate(target, grip)
  const reference = { x: 230, y: 170 }
  const origin = await calibrate(source, reference)
  const x = reference.x + destination.x - origin.x
  const y = reference.y + destination.y - origin.y
  const { width, height } = source.viewportSize()!
  expect(x >= width || y >= height).toBe(true)

  const before = await rectOf(source, FIRST_TERMINAL)
  const expected = { x: grip.x - GRIP.x, y: grip.y - GRIP.y }
  const release = await observeRelease(source)
  const outline = preview(target)
  await take(source, FIRST_TERMINAL)
  await source.mouse.move(x, y)
  await expect(outline).toBeVisible()
  await expect(outline).toHaveText('Terminal 1')
  await expect(outline).toHaveJSProperty('inert', true)
  await expect(outline).toHaveCSS('pointer-events', 'none')
  expect(await outline.boundingBox()).toMatchObject(expected)
  await expect(held(source)).toHaveCount(1)
  await expect(target.locator('.wos-terminal-mount')).toHaveCount(0)
  if (cancel) {
    await source.keyboard.press('Escape')
    await expect(outline).toHaveCount(0)
  }
  await source.mouse.up()
  await expectNoDrag(source)
  await expect(outline).toHaveCount(0)
  if (cancel) return expectRect(source, FIRST_TERMINAL, before)

  expect(await release.jsonValue()).toEqual({ screen: destination })
  await expect(windowFrame(source, FIRST_TERMINAL)).toHaveCount(0)
  await expect(windowFrame(target, FIRST_TERMINAL)).toBeVisible()
  await expectRect(target, FIRST_TERMINAL, expected)
}
