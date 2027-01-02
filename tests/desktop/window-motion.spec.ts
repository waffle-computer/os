import { expect, test, type Locator, type Page } from '@playwright/test'
import { screenshotCanvas } from '../e2e/screenshot'
import { closeButton, task } from '../e2e/desktop-controls'

const settings = (page: Page) => page.locator('.wos-win[data-app-id="Settings"]')
const terminal = (page: Page) => page.getByRole('textbox', { name: 'Terminal input' })
const control = (frame: Locator, name: string) => frame.getByRole('button', { name, exact: true })

// Hold real effects at a known point so a busy browser cannot skip a sampled frame.
async function holdMotion(page: Page) {
  await page.evaluate(() => {
    const animate = Element.prototype.animate
    Element.prototype.animate = function (...args) {
      const animation = animate.apply(this, args)
      if (this.matches('.wos-win')) animation.pause()
      return animation
    }
  })
}

async function sample(frame: Locator, fraction = 0.3) {
  await expect.poll(() => frame.evaluate((element) => element.getAnimations().length)).toBe(1)
  return frame.evaluate((element, progress) => {
    const effects = element.getAnimations()
    if (!effects.length) throw new Error('No window motion')
    for (const effect of effects)
      effect.currentTime = Number(effect.effect!.getTiming().duration) * progress
    const { width, height, x, y } = element.getBoundingClientRect()
    const { opacity, visibility } = getComputedStyle(element)
    return {
      width,
      height,
      x,
      y,
      opacity: Number(opacity),
      visibility,
      inert: element.hasAttribute('inert'),
    }
  }, fraction)
}

async function finish(frame: Locator) {
  await frame.evaluate((element) => {
    for (const effect of element.getAnimations()) effect.finish()
  })
  await expect.poll(() => frame.evaluateAll((els) => els[0]?.getAnimations().length ?? 0)).toBe(0)
}

function expectPartial(pose: Awaited<ReturnType<typeof sample>>) {
  expect(pose.visibility).toBe('visible')
  expect(pose.opacity).toBeGreaterThan(0)
  expect(pose.opacity).toBeLessThan(1)
}

test.use({ reducedMotion: 'no-preference' })

test.beforeEach(async ({ page }) => {
  await page.goto('/')
  await expect(terminal(page)).toBeFocused()
  await finish(page.locator('.wos-terminal-window'))
  await holdMotion(page)
})

test('window buttons animate live content and hand focus back before disappearance', async ({
  page,
}) => {
  const frame = settings(page)
  await task(page, 'Settings').click()
  const opening = await sample(frame)
  expectPartial(opening)
  await finish(frame)
  const normal = (await frame.boundingBox())!
  expect(opening.width).toBeLessThan(normal.width)

  await control(frame, 'Maximize').click()
  const larger = await sample(frame)
  await finish(frame)
  const full = (await frame.boundingBox())!
  expect(larger.width).toBeGreaterThan(normal.width)
  expect(larger.width).toBeLessThan(full.width)
  await control(frame, 'Restore').click()
  const smaller = await sample(frame)
  expect(smaller.height).toBeGreaterThan(normal.height)
  expect(smaller.height).toBeLessThan(full.height)
  await finish(frame)
  expect(await frame.boundingBox()).toEqual(normal)

  await control(frame, 'Minimize').click()
  const leaving = await sample(frame)
  expectPartial(leaving)
  expect(leaving.y).toBeGreaterThan(normal.y)
  expect(leaving.width).toBeLessThan(opening.width)
  expect(leaving.inert).toBe(true)
  await expect(terminal(page)).toBeFocused()
  await page.keyboard.type('echo')
  await expect(page.getByRole('list', { name: 'Terminal screen' })).toContainText('❯ echo')
  await finish(frame)
  await expect(frame).toBeHidden()

  await task(page, 'Settings').click()
  const back = await sample(frame)
  expectPartial(back)
  expect(back.inert).toBe(false)
  expect(back.y).toBeGreaterThan(normal.y)
  expect(back.width).toBeLessThan(normal.width)
  await finish(frame)
  expect(await frame.boundingBox()).toEqual(normal)

  await closeButton(frame).click()
  const closing = await sample(frame)
  expectPartial(closing)
  expect(closing.width).toBeLessThan(normal.width)
  expect(closing.inert).toBe(true)
  await expect(frame.locator('.waffle-settings')).toBeVisible()
  await expect(terminal(page)).toBeFocused()
  await finish(frame)
  await expect(frame).toHaveCount(0)
})

test('the taskbar reverses a moving terminal without a jump', async ({ page }) => {
  const frame = page.locator('.wos-terminal-window')
  const button = task(page, 'Terminal')
  const normal = await frame.boundingBox()
  await control(frame, 'Minimize').click()
  const leaving = await sample(frame)
  expectPartial(leaving)
  await button.click()
  const start = await sample(frame, 0)
  expect(start.y).toBeCloseTo(leaving.y, 1)
  expect(start.width).toBeCloseTo(leaving.width, 1)
  expect(start.opacity).toBeCloseTo(leaving.opacity, 2)
  await expect(terminal(page)).toBeFocused()
  const returning = await sample(frame)
  expect(returning.width).toBeGreaterThan(leaving.width)
  await button.click()
  expect((await sample(frame, 0)).width).toBeCloseTo(returning.width, 1)
  await finish(frame)
  await expect(frame).toBeHidden()
  await button.click()
  await finish(frame)
  await expect(terminal(page)).toBeFocused()
  expect(await frame.boundingBox()).toEqual(normal)
})

test('a closing terminal keeps its last picture and gives up input', async ({ page }) => {
  const frame = page.locator('.wos-terminal-window')
  await page.keyboard.type('last line')
  await expect(frame.getByRole('list', { name: 'Terminal screen' })).toContainText('last line')
  await closeButton(frame).click()
  const exit = page.locator('.wos-win.is-leaving')
  expectPartial(await sample(exit))
  await expect(exit.locator('canvas').first()).toBeVisible()
  await expect(exit).toContainText('last line')
  await expect(terminal(page)).toHaveCount(0)
  await finish(exit)
  await expect(exit).toHaveCount(0)
})

test('system motion changes explain a saved switch and release it without changing it', async ({
  page,
}) => {
  const frame = settings(page)
  await task(page, 'Settings').click()
  await finish(frame)
  await control(frame, 'Desktop').click()
  const toggle = frame.getByRole('switch', { name: 'Animate windows' })
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  await expect(page.locator('.waffle-desktop')).toHaveAttribute('data-motion', 'false')
  await control(frame, 'Minimize').click()
  await expect(frame).toBeHidden()
  await task(page, 'Settings').click()
  await expect(frame).toBeVisible()
  expect(await frame.evaluate((el) => el.getAnimations())).toEqual([])
  await toggle.click()
  await expect(toggle).toBeChecked()
  await expect(page.locator('.waffle-desktop')).toHaveAttribute('data-motion', 'true')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(toggle).toHaveAccessibleDescription('Reduced motion is on for this device')
  await expect(toggle).toBeChecked()
  await control(frame, 'Maximize').click()
  await expect(control(frame, 'Restore')).toBeVisible()
  expect(await frame.evaluate((el) => el.getAnimations())).toEqual([])
  await closeButton(frame).click()
  await expect(frame).toHaveCount(0)
  await page.reload()
  await expect(terminal(page)).toBeFocused()
  await task(page, 'Settings').click()
  await control(frame, 'Desktop').click()
  await expect(toggle).toBeChecked()
  await expect(toggle).toHaveAccessibleDescription('Reduced motion is on for this device')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await expect(toggle).toHaveAccessibleDescription('')
  await holdMotion(page)
  await control(frame, 'Minimize').click()
  expectPartial(await sample(frame))
})

// The outgoing window is inert, so hit testing alone cannot tell which window painted last.
test('closing Settings behind Terminal leaves the overlapping title in front', async ({ page }) => {
  const back = settings(page)
  const front = page.locator('.wos-terminal-window')
  await task(page, 'Settings').click()
  await finish(back)
  await task(page, 'Terminal').click()
  await expect(terminal(page)).toBeFocused()
  const point = await front.locator('.wos-win-bar').evaluate((bar) => {
    bar.style.background = 'rgb(32, 160, 96)'
    const rect = bar.getBoundingClientRect()
    return { x: Math.floor(rect.x + rect.width / 4), y: Math.floor(rect.y + rect.height / 2) }
  })
  await closeButton(back).click()
  const exit = await sample(back, 0.1)
  expectPartial(exit)
  expect(point.x).toBeGreaterThan(exit.x)
  expect(point.x).toBeLessThan(exit.x + exit.width)
  expect(point.y).toBeGreaterThan(exit.y)
  expect(point.y).toBeLessThan(exit.y + exit.height)
  await using pixels = await screenshotCanvas(page)
  const color = await pixels.evaluate(
    (ctx, { x, y }) => Array.from(ctx.getImageData(x, y, 1, 1).data),
    point,
  )
  expect(color).toEqual([32, 160, 96, 255])
  await expect(terminal(page)).toBeFocused()
  await finish(back)
  await expect(back).toHaveCount(0)
})
