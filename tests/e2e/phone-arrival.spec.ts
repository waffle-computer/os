import { expect, type Page } from '@playwright/test'
import { openDesktop } from './desktop'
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
