import { expect, type Page } from '@playwright/test'
import { openDesktop, windowFrame } from './desktop'
import { taskbar } from './desktop-controls'
import {
  expectCentred,
  expectFront,
  card,
  glass,
  openOverview,
  openTerminals,
  PHONE,
  restingBox,
  visiblePart,
  WIDTH,
} from './phone'
import { SLOW_TAPS } from './touch'
import { screen, test } from './workspace'

test.use(PHONE)
test.use(SLOW_TAPS)

/** One animation frame of a window that opens. */
interface Sample {
  readonly x: number
  readonly width: number
  readonly opacity: string
  readonly focused: boolean
}

/** Watches window `id` from the first frame it is there until it fills the screen. */
async function watchArrival(page: Page, id: string): Promise<() => Promise<readonly Sample[]>> {
  const samples = await page.evaluateHandle(
    ({ id, width }) => {
      const samples: Sample[] = []
      const { promise, resolve } = Promise.withResolvers<readonly Sample[]>()
      const look = () => {
        const frame = document.querySelector(`.wos-win[data-window-id="${id}"]`)
        if (!frame) return requestAnimationFrame(look)
        const box = frame.getBoundingClientRect()
        samples.push({
          x: box.x,
          width: box.width,
          opacity: getComputedStyle(frame).opacity,
          focused: frame.contains(document.activeElement),
        })
        if (box.x === 0 && box.width === width) return resolve(samples)
        return requestAnimationFrame(look)
      }
      requestAnimationFrame(look)
      return { promise }
    },
    { id, width: WIDTH },
  )
  return () => samples.evaluate(({ promise }) => promise)
}

function expectInFront(samples: readonly Sample[]): void {
  expect(samples.filter(({ opacity }) => opacity !== '1')).toEqual([])
  expect(samples.filter(({ focused }) => !focused)).toEqual([])
}

test('a new window zooms up from its card, or slides in over an app, and takes typing at once', async ({
  page,
}) => {
  await openDesktop(page)
  await openTerminals(page, 2)
  await openOverview(page)
  await expectCentred(card(page, 'terminal-2'))
  const size = (await restingBox(card(page, 'terminal-2'))).width
  const zoomed = await watchArrival(page, 'terminal-3')
  const at = await visiblePart(glass(page).locator('[data-action="new-terminal"]'))
  await page.touchscreen.tap(at.x, at.y)
  await page.keyboard.type('echo one')
  const zoom = await zoomed()
  expectInFront(zoom)
  expect(zoom[0]!.width).toBeGreaterThanOrEqual(size - 1)
  expect(zoom.some(({ width }) => width > size + 1 && width < WIDTH - 1)).toBe(true)
  expect(zoom.map(({ width }) => width)).toEqual(
    zoom.map(({ width }) => width).toSorted((a, b) => a - b),
  )
  await expectFront(page, 'terminal-3')
  await expect.poll(() => screen(page)).toMatch(/echo one$/)

  const slid = await watchArrival(page, 'terminal-4')
  await page.keyboard.press('Alt+Shift+Enter')
  await page.keyboard.type('echo two')
  const slide = await slid()
  expectInFront(slide)
  for (const { width } of slide) expect(width).toBeCloseTo(WIDTH, 1)
  expect(slide.some(({ x }) => x > 1 && x < WIDTH)).toBe(true)
  await expectFront(page, 'terminal-4')
  await expect.poll(() => screen(page)).toMatch(/echo two$/)
})

const FITTED = 500

const screens = [
  { viewport: PHONE.viewport, fitted: FITTED },
  // Above the keyboard, the picker's height limit would make even a centred card narrower.
  { viewport: { width: 320, height: 568 }, fitted: 294 },
  { viewport: { width: 375, height: 667 }, fitted: 352 },
]

for (const { viewport, fitted } of screens) {
  test(`the card and shortcut row travel together when the keyboard opens mid-zoom at ${viewport.width}×${viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport)
    await checkZoom(page, viewport.width, fitted)
  })
}

async function checkZoom(page: Page, width: number, fitted: number) {
  await openDesktop(page)
  const rowBottom = fitted - (await taskbar(page).boundingBox())!.height
  await openOverview(page)
  const add = glass(page).locator('[data-action="new-terminal"]')
  await add.focus()
  await expectCentred(add, width)
  await restingBox(add)

  const { before, resized, between, appHeight } = await add.evaluate(
    async (button: HTMLElement, height) => {
      button.click()
      const frame = document.querySelector('.wos-win[data-window-id="terminal-2"]')!
      const row = frame.querySelector('.touch-keys')!
      const layer = frame.closest('.wos-wm')!
      const app = frame.querySelector<HTMLElement>('.wos-win-body')!
      const sample = () => {
        const { width, bottom } = frame.getBoundingClientRect()
        return {
          width,
          bottom,
          row: row.getBoundingClientRect().bottom,
          clip: layer.getBoundingClientRect().bottom,
          focused: frame.contains(document.activeElement),
        }
      }
      await new Promise(requestAnimationFrame)
      const before = sample()
      const viewport = window.visualViewport!
      Object.defineProperty(viewport, 'height', { value: height, configurable: true })
      viewport.dispatchEvent(new Event('resize'))
      const resized = sample()
      const appHeight = app.offsetHeight
      let between = resized
      while (between.bottom >= before.bottom && layer.hasAttribute('data-wm-cards')) {
        await new Promise(requestAnimationFrame)
        between = sample()
      }
      return { before, resized, between, appHeight }
    },
    fitted,
  )

  expect(resized.width).toBeCloseTo(before.width, 0)
  expect(resized.bottom).toBeCloseTo(before.bottom, 0)
  expect(resized.row).toBeCloseTo(before.row, 0)
  expect(between.bottom).toBeLessThan(before.bottom)
  expect(between.bottom).toBeGreaterThan((before.bottom + rowBottom) / 2)
  for (const { bottom, row, clip, focused } of [resized, between]) {
    expect(focused).toBe(true)
    expect(row).toBeCloseTo(bottom, 0)
    expect(clip).toBeGreaterThanOrEqual(bottom - 1)
  }
  await expectFront(page, 'terminal-2')
  await expect(page.locator('#keys')).toBeVisible()
  const body = windowFrame(page, 'terminal-2').locator('.wos-win-body')
  expect(await body.evaluate((el: HTMLElement) => el.offsetHeight)).toBe(appHeight)
  await expect
    .poll(() => page.locator('#keys').evaluate((el) => el.getBoundingClientRect().bottom))
    .toBe(rowBottom)
  await expect(taskbar(page)).toBeInViewport({ ratio: 1 })
  expect((await taskbar(page).boundingBox())!.y).toBe(rowBottom)
}

function fitKeyboard(page: Page, height: number) {
  return page.evaluate((height) => {
    const viewport = window.visualViewport!
    Object.defineProperty(viewport, 'height', { value: height, configurable: true })
    viewport.dispatchEvent(new Event('resize'))
    const row = document.querySelector('#keys')!.getBoundingClientRect()
    const handle = document.querySelector('.wos-home-handle')!.getBoundingClientRect()
    return { bottom: row.bottom, gap: row.top - handle.bottom }
  }, height)
}

/** The touch keys meet the top of the taskbar when the keyboard settles. */
async function keyPositions(page: Page) {
  const { height } = (await taskbar(page).boundingBox())!
  return {
    full: { bottom: PHONE.viewport.height - height, gap: 0 },
    fitted: { bottom: FITTED - height, gap: 0 },
  }
}

test('a late keyboard lifts the keys and handle together', async ({ page }) => {
  await openDesktop(page)
  const { full, fitted } = await keyPositions(page)
  expect(await fitKeyboard(page, FITTED)).toEqual(full)
  await expect.poll(() => fitKeyboard(page, FITTED)).toEqual(fitted)
  expect(await fitKeyboard(page, PHONE.viewport.height)).toEqual(full)
})

test('the keyboard fits at once with reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await openDesktop(page)
  const { fitted } = await keyPositions(page)
  expect(await fitKeyboard(page, FITTED)).toEqual(fitted)
})
