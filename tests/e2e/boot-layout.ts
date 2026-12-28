import { expect, type Page } from '@playwright/test'

const TRANSPARENT = 'rgba(0, 0, 0, 0)'
const MIN_CONTRAST = 4.5

function luminance(rgb: string): number {
  const channels = rgb.match(/^rgb\((\d+), (\d+), (\d+)\)$/)
  if (!channels) throw new Error('Expected an opaque firmware color, got ' + rgb)
  const linear = (value: string) => {
    const c = Number(value) / 255
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  const [r, g, b] = channels.slice(1).map(linear)
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}

export async function expectPlainFrame(page: Page) {
  const boot = page.locator('#bootloader')
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute(
    'href',
    /^data:image\/svg\+xml[;,]/,
  )
  await expect(boot).not.toHaveCSS('background-color', TRANSPARENT)
  await expect(boot).toHaveCSS('background-image', 'none')
  await expect(boot.locator('.boot-topbar, .boot-title, img, svg, header')).toHaveCount(0)
  await expect(boot).not.toContainText('WAFFLE OS FIRMWARE')
  const hints = boot.locator('.boot-bottombar')
  await expect(hints).toHaveCSS('background-color', TRANSPARENT)
  await expect(hints).toHaveCSS('box-shadow', 'none')
  await expect(hints).toHaveCSS('border-top-width', '0px')
  const gap = await hints.evaluate((el) => innerHeight - el.getBoundingClientRect().bottom)
  expect(gap).toBeGreaterThanOrEqual(0)
  expect(gap).toBeLessThanOrEqual(24)
  const overflow = await boot
    .locator('.boot-main, .boot-bottombar, button')
    .evaluateAll((nodes) =>
      nodes.filter((el) => el.scrollWidth > el.clientWidth).map((el) => el.className),
    )
  expect(overflow).toEqual([])
}

async function expectLegibleText(page: Page, singleLine: boolean) {
  const parts = page.locator(
    '#bootloader :is(legend, .wos-tui-ali-label, .wos-tui-ali-meta, .boot-hints span, .boot-touch-hint):visible',
  )
  const samples = await parts.evaluateAll((nodes) =>
    nodes.map((el) => {
      const range = document.createRange()
      range.selectNodeContents(el)
      const style = getComputedStyle(el)
      const selected = el.closest('[data-selected="true"]')
      return {
        label: el.textContent,
        ink: style.color,
        fill: style.backgroundColor,
        background: getComputedStyle(selected ?? document.getElementById('bootloader')!)
          .backgroundColor,
        lines: range.getBoundingClientRect().height / parseFloat(style.lineHeight),
      }
    }),
  )
  expect(samples.length).toBeGreaterThan(5)
  for (const { label, ink, fill, background, lines } of samples) {
    expect(fill, label ?? '').toBe(TRANSPARENT)
    const a = luminance(ink)
    const b = luminance(background)
    const contrast = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
    expect(contrast, label ?? '').toBeGreaterThanOrEqual(MIN_CONTRAST)
    expect(lines).toBeGreaterThan(0)
    if (singleLine) expect(lines, label ?? '').toBeLessThan(1.5)
  }
}

export async function expectFramedMenu(page: Page, singleLine = true) {
  const list = page.getByRole('group', { name: /select boot target/i })
  await expect(list).toBeVisible()
  await page.evaluate(() => document.fonts.ready.then(() => {}))
  await expectPlainFrame(page)
  await expect(page.locator('#bootloader')).not.toContainText('ABI ')
  await expect(list.locator('legend')).toHaveText('Select boot target')
  await expect(list).toHaveCSS('border-top-width', '1px')
  await expect(list).toHaveCSS('border-radius', '0px')
  await expect(list).toHaveCSS('box-shadow', 'none')
  const { x, y, width } = (await list.boundingBox())!
  expect(x).toBeLessThanOrEqual(40)
  expect(y).toBeLessThanOrEqual(45)
  const available = await page.locator('#bootloader .boot-main').evaluate((el) => el.clientWidth)
  expect(Math.abs(width - available)).toBeLessThanOrEqual(1)
  const stripe = list.locator('[data-selected="true"]')
  await expect(stripe).toHaveCount(1)
  await expect(stripe).not.toHaveCSS('background-color', TRANSPARENT)
  const screen = await page
    .locator('#bootloader')
    .evaluate((el) => getComputedStyle(el).backgroundColor)
  await expect(stripe).not.toHaveCSS('background-color', screen)
  const marker = stripe.locator('.wos-tui-ali-icon')
  await expect(marker).toHaveCSS('color', TRANSPARENT)
  expect(
    await marker.evaluate((el) => parseFloat(getComputedStyle(el, '::before').borderLeftWidth)),
  ).toBeGreaterThan(0)
  const others = list.locator('button:not([data-selected])')
  await expect(others).toHaveCount(3)
  for (const row of await others.all()) await expect(row).toHaveCSS('background-color', TRANSPARENT)
  const positions = await list
    .locator('.wos-tui-ali-label')
    .evaluateAll((labels) => labels.map((label) => Math.round(label.getBoundingClientRect().left)))
  expect(new Set(positions).size).toBe(1)
  await expectLegibleText(page, singleLine)
}

export async function doubleText(page: Page) {
  const root = page.locator('#bootloader')
  const px = await root.evaluate((el) => 2 * parseFloat(getComputedStyle(el).fontSize))
  await root.evaluate((el, size) => el.style.setProperty('--font-size', size), px + 'px')
  await expect(root).toHaveCSS('font-size', px + 'px')
}

type Press = (x: number, y: number) => Promise<void>

export function repeatResetPress(page: Page, touch: boolean) {
  const press: Press = (x, y) => (touch ? page.touchscreen.tap(x, y) : page.mouse.click(x, y))
  return checkResetPress(page, press)
}

export function repeatResetEdge(page: Page, tap: Press) {
  return checkResetPress(page, tap, { x: 175, inset: 3 })
}

/** Use the same screen coordinates twice, even if the first press replaces the whole menu. */
async function checkResetPress(page: Page, press: Press, edge?: { x: number; inset: number }) {
  const boot = page.locator('#bootloader')
  const target = boot.getByRole('button', { name: /Reset workspace/ })
  const cancel = boot.getByRole('button', { name: /^Cancel$/i })
  const confirm = boot.getByRole('button', { name: /^Reset \/home\/user$/i })
  const url = page.url()
  await target.evaluate(async (el) => {
    await document.fonts.ready
    el.scrollIntoView({ block: 'nearest' })
  })
  const { top, bottom } = await target.evaluate((el) => {
    const viewport = el.closest('.boot-main')!.getBoundingClientRect()
    const row = el.getBoundingClientRect()
    return { top: Math.max(row.top, viewport.top), bottom: Math.min(row.bottom, viewport.bottom) }
  })
  expect(bottom).toBeGreaterThan(top)
  const x = edge?.x ?? 150
  const y = edge ? Math.floor(bottom) - edge.inset : (top + bottom) / 2
  await press(x, y)
  await expect(cancel).toBeFocused()
  await expect(confirm).toBeVisible()
  const secondHit = await page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.closest('button')?.textContent,
    { x, y },
  )
  expect(secondHit).toBeUndefined()
  await press(x, y)
  await expect(boot).toHaveAttribute('data-boot-view', 'reset')
  await expect(confirm).toBeEnabled()
  await expect(confirm).not.toBeFocused()
  expect(page.url()).toBe(url)
  const clearance = edge ? 45 : 0
  expect((await cancel.boundingBox())!.y - bottom).toBeGreaterThanOrEqual(clearance)
  expect((await confirm.boundingBox())!.y - bottom).toBeGreaterThanOrEqual(clearance)
}
