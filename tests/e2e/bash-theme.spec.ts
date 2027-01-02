import { expect, type Locator, type Page } from '@playwright/test'
import { screen, submit } from './console'
import { FIRST_TERMINAL, openDesktop, windowFrame } from './desktop'
import { task } from './desktop-controls'
import { PHONE } from './phone'
import { screenshotCanvas } from './screenshot'
import { current, test } from './workspace'

test.use(PHONE)

const themes = [
  { name: 'Everforest', key: 'everforest' },
  { name: 'Catppuccin Latte', key: 'catppuccin-latte' },
]
const ink = [
  { text: 'Welcome to Waffle OS', color: '--blue' },
  { text: 'Open apps', color: '--foreground' },
  { text: 'orchard', color: '--blue' },
  { text: 'apples', color: '--magenta' },
  { text: '?', color: '--yellow' },
  { text: '✗', color: '--red' },
  { text: '❯', color: '--green' },
]

async function switchTheme(page: Page, theme: (typeof themes)[number]) {
  await task(page, 'Command bar').click()
  await page.getByRole('combobox', { name: 'Search commands' }).fill(theme.name)
  await page.getByRole('option', { name: theme.name, exact: true }).click()
  await expect(page.locator(`[data-theme="${theme.key}"]`).first()).toBeVisible()
}

interface Sample {
  text: string
  color: string
  x: number
  y: number
}

/** Compare the glyphs in each run, allowing for antialiasing of thin strokes. */
function mismatchedColors(
  ctx: OffscreenCanvasRenderingContext2D,
  { cols, rows, samples }: { cols: number; rows: number; samples: Sample[] },
) {
  const style = getComputedStyle(document.querySelector('[data-theme]')!)
  const width = ctx.canvas.width / cols
  const height = ctx.canvas.height / rows
  const distance = ({ text, color, x, y }: Sample) => {
    const target = Number.parseInt(style.getPropertyValue(color).trim().slice(1), 16)
    const pixels = ctx.getImageData(x * width, y * height, text.length * width, height).data
    let closest = Infinity
    for (let i = 0; i < pixels.length; i += 4) {
      const red = Math.abs(pixels[i]! - (target >> 16))
      const green = Math.abs(pixels[i + 1]! - ((target >> 8) & 255))
      const blue = Math.abs(pixels[i + 2]! - (target & 255))
      closest = Math.min(closest, Math.max(red, green, blue))
    }
    return { text, color, closest }
  }
  return samples.map(distance).filter((sample) => sample.closest > 22)
}

async function unmatched(canvas: Locator, cols: number, rows: number, lines: string[]) {
  const samples = ink.map(({ text, color }) => {
    const row = lines.findIndex((line) => line.startsWith('orchard ') && line.includes(text))
    const y = row < 0 ? lines.findIndex((line) => line.includes(text)) : row
    const x = lines[y]!.indexOf(text)
    return { text, color, x, y }
  })
  await using shot = await screenshotCanvas(canvas)
  return shot.evaluate(mismatchedColors, { cols, rows, samples })
}

test('switching themes recolors the welcome, Git details and both results in the same terminal', async ({
  page,
}) => {
  test.setTimeout(180_000)
  await openDesktop(page)
  const canvas = windowFrame(page, FIRST_TERMINAL).locator('.ghostty-webgpu-canvas')
  const original = await canvas.elementHandle()
  const owner = await current(page)
  await owner.evaluate(async ({ runtime }) => {
    const fs = runtime.filesystem
    const dir = '/home/user/orchard'
    await fs.mkdirp(dir + '/.git/refs/heads')
    await fs.writeFile(dir + '/.git/config', '[core]\nrepositoryformatversion = 0\n')
    await fs.writeFile(dir + '/.git/HEAD', 'ref: refs/heads/apples\n')
    await fs.writeFile(dir + '/fruit', 'apple')
  })
  await submit(page, 'cd orchard && false')
  await expect.poll(() => screen(page)).toMatch(/orchard apples \? ✗$/)
  await submit(page, 'echo $?')
  await expect
    .poll(() => screen(page))
    .toMatch(/orchard apples \? ✗ echo \$\?\n1\n\norchard apples \? ❯$/)
  const text = await screen(page)
  const { cols, rows } = await owner.evaluate((s) => s.status())
  if (!cols || !rows) throw new Error('Missing terminal size')
  for (const theme of themes) {
    await switchTheme(page, theme)
    expect(await canvas.evaluate((el, old) => el === old, original)).toBe(true)
    expect(await screen(page)).toBe(text)
    await expect.poll(() => unmatched(canvas, cols, rows, text.split('\n'))).toEqual([])
  }
})
