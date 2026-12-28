import { expect, test, type Locator, type Page } from '@playwright/test'
import { LayoutMode } from '../../src/wm'
import { closeButton, task } from '../e2e/desktop-controls'
import { expectNoDrag, GRIP, take } from '../e2e/drag'

const RIGHT_OVERHANG = 180

async function box(target: Locator) {
  const rect = await target.boundingBox()
  if (!rect) throw new Error(`Missing box for ${target}`)
  return rect
}

// WebKit's keyboard preference determines whether Tab or Option+Tab visits buttons.
async function buttonTab(page: Page, browserName: string) {
  const plain = 'Tab'
  if (browserName !== 'webkit') return plain
  await page.setContent('<button>Probe</button><input>')
  await page.keyboard.press(plain)
  const tag = await page.evaluate(() => document.activeElement?.tagName)
  if (tag === 'BUTTON') return plain
  expect(tag).toBe('INPUT')
  return 'Alt+Tab'
}

async function selectTask(page: Page, name: string) {
  const { x, y, width, height } = await box(task(page, name))
  await page.mouse.click(x + width / 2, y + height / 2)
}

async function dragPastEdges(page: Page, layer: Locator, settings: Locator) {
  const area = await box(layer)
  const { width } = await box(settings)
  const x = area.x + area.width - width + RIGHT_OVERHANG
  const y = area.y + area.height / 2
  await take(page, (await settings.getAttribute('data-window-id'))!)
  await page.mouse.move(x + GRIP.x, y + GRIP.y, { steps: 10 })
  await page.mouse.up()
  await expectNoDrag(page)
  await expect.poll(() => box(settings)).toMatchObject({ x, y })
  await expect(closeButton(settings)).toBeInViewport({ ratio: 1 })
}

test.use({ viewport: { width: 1440, height: 900 } })

test('tabbing to clipped Settings controls moves only the floating window that owns them', async ({
  page,
  browserName,
}) => {
  const tab = await buttonTab(page, browserName)
  await page.goto('/')
  const layer = page.locator('.wos-wm')
  const terminal = layer.locator('.wos-terminal-window')
  const input = terminal.getByRole('textbox', { name: 'Terminal input' })
  await expect(input).toBeFocused()
  await expect(layer).toHaveAttribute('data-wm-mode', LayoutMode.Floating)
  const original = await box(terminal)

  // Settings can scroll its own panel. The shared layer must never pan with it.
  async function expectStationaryDesktop(step: string) {
    const offset = await layer.evaluate((el) => [el.scrollLeft, el.scrollTop])
    expect.soft(offset, step).toEqual([0, 0])
    expect.soft(await box(terminal), step).toEqual(original)
  }

  await selectTask(page, 'Settings')
  const settings = layer.locator('.wos-win[data-app-id="Settings"]')
  const client = settings.locator('.desktop-client')
  const themes = settings.getByRole('button', { name: /^All \d+ themes$/ })
  const blur = settings.getByRole('slider', { name: 'Background blur' })
  await expect(client).toBeFocused()
  await dragPastEdges(page, layer, settings)
  const dropped = await box(settings)
  const area = await box(layer)
  expect((await box(themes)).x).toBeGreaterThan(area.x + area.width)
  expect((await box(blur)).y).toBeGreaterThan(area.y + area.height)
  await selectTask(page, 'Terminal')
  await expect(input).toBeFocused()
  await selectTask(page, 'Settings')
  await expect(client).toBeFocused()
  expect(await box(settings)).toEqual(dropped)
  await expectStationaryDesktop('taskbar return')

  const nav = settings.getByRole('navigation', { name: 'Settings' })
  for (const name of ['Appearance', 'Desktop', 'Terminal', 'Shortcuts']) {
    await page.keyboard.press(tab)
    await expect(nav.getByRole('button', { name })).toBeFocused()
    expect(await box(settings)).toEqual(dropped)
  }

  await page.keyboard.press(tab)
  await expect(themes).toBeFocused()
  await expect(themes).toBeInViewport({ ratio: 1 })
  await expectStationaryDesktop('right edge')
  const revealed = await box(settings)
  expect.soft(revealed.x).toBeLessThan(dropped.x)
  expect.soft(revealed.y).toBe(dropped.y)

  // The number of wallpaper buttons varies with the theme.
  const controls = await settings.locator('.settings-panel :is(button, input)').count()
  for (let i = 0; i < controls; i++) {
    await page.keyboard.press(tab)
    if (await blur.evaluate((el) => el === document.activeElement)) break
  }
  await expect(blur).toBeFocused()
  await expect(blur).toBeInViewport({ ratio: 1 })
  await expect(closeButton(settings)).toBeInViewport({ ratio: 1 })
  await expectStationaryDesktop('bottom edge')
  const final = await box(settings)
  expect.soft(final.x).toBe(revealed.x)
  expect.soft(final.y).toBeLessThan(revealed.y)

  await selectTask(page, 'Terminal')
  await expect(input).toBeFocused()
  await page.keyboard.type('still here')
  await expect(terminal.getByRole('list', { name: 'Terminal screen' })).toContainText(
    '❯ still here',
  )
  await expectStationaryDesktop('terminal input')
  expect(await page.pageErrors()).toEqual([])
})
