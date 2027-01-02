import { expect, type Page } from '@playwright/test'
import { rendered, submit } from './console'
import { screenshotCanvas } from './screenshot'
import {
  open,
  screen,
  test,
  visibleLines,
  withPersistentContext,
  WorkspaceProfile,
} from './workspace'

const VIEWPORT = { width: 1432, height: 861 }
const DENSITY = 2
const BACKGROUND = [0x11, 0x13, 0x1a]
const CHANNEL_TOLERANCE = 2
const PROMPT = '~\n❯'

interface Copy {
  operation: GlobalCompositeOperation
  rectangle: number[]
}

declare global {
  interface Window {
    consoleCopies: Copy[]
  }
}

// Record self-copies from navigation for diagnosis. Only the painted result is required.
function traceCopies() {
  window.consoleCopies = []
  const proto = CanvasRenderingContext2D.prototype
  proto.drawImage = new Proxy(proto.drawImage, {
    apply(method, context: CanvasRenderingContext2D, args) {
      if (args[0] === context.canvas && context.canvas.closest('#terminal'))
        window.consoleCopies.push({
          operation: context.globalCompositeOperation,
          rectangle: args.slice(1),
        })
      return Reflect.apply(method, context, args)
    },
  })
}

async function samplePrompt(page: Page, name: string) {
  await rendered(page)
  const lines = await visibleLines(page)
  const prompt = lines.findLastIndex((line) => line.trimEnd().length > 0)
  expect(
    lines
      .slice(prompt - 1, prompt + 1)
      .map((line) => line.trimEnd())
      .join('\n'),
  ).toBe(PROMPT)
  expect(prompt + 1).toBeLessThan(lines.length)

  // Capture the composite before reading the live canvas. Transparent cells can still paint black.
  await using shot = await screenshotCanvas(page)
  const paint = await shot.evaluate((image, rows) => {
    const canvas = document.querySelector<HTMLCanvasElement>('#terminal .ghostty-webgpu-canvas')!
    const box = canvas.getBoundingClientRect()
    const { width, height } = canvas
    const x = Math.floor(box.left + box.width / 2)
    const pixels = image.getImageData(x, 0, 1, image.canvas.height).data
    const backing = canvas.getContext('2d')!.getImageData(Math.floor(width / 2), 0, 1, height).data
    const samples = Array.from({ length: rows }, (_, row) => {
      const fraction = (row + 0.5) / rows
      const offset = Math.floor(box.top + box.height * fraction) * 4
      const rgb = Array.from(pixels.subarray(offset, offset + 3))
      const alpha = backing[Math.floor(height * fraction) * 4 + 3]
      return { row, rgb, alpha }
    })
    return {
      width,
      height,
      density: devicePixelRatio,
      samples,
      copies: window.consoleCopies.splice(0),
    }
  }, lines.length)
  await test.info().attach(name, {
    contentType: 'application/json',
    body: JSON.stringify({ prompt, ...paint }),
  })
  // Only the blank rows below the cursor must show the default background.
  const wrong = paint.samples
    .slice(prompt + 1)
    .filter(
      ({ rgb }) =>
        rgb.length !== BACKGROUND.length ||
        rgb.some((channel, i) => Math.abs(channel - BACKGROUND[i]!) > CHANNEL_TOLERANCE),
    )
  expect.soft(wrong, name).toEqual([])
  return paint
}

async function checkBackground(page: Page) {
  await page.addInitScript(traceCopies)
  await open(page)
  await expect(page.locator('#terminal .ghostty-webgpu-input')).toBeFocused()
  await expect(page.locator('#terminal .ghostty-webgpu-canvas')).toBeVisible()
  const first = await samplePrompt(page, 'First prompt')
  expect(first.density).toBe(DENSITY)

  await page.keyboard.press('Enter')
  await expect.poll(() => screen(page)).toMatch(/~\n❯\n~\n❯$/)
  await samplePrompt(page, 'After Enter')

  // Put one unique prompt on row three. Ctrl+L moves it up two rows, as in the reported frame.
  const header = String.raw`printf '\e[H\e[2Jone\e[48;2;0;0;0m%*s\e[0m\n%s\n' "$((COLUMNS-4))" '' "$BASH_VERSION"`
  await submit(page, header)
  await expect.poll(() => screen(page)).toMatch(/^one\n\d+\.\d+.*\n~\n❯$/)
  const before = await samplePrompt(page, 'Two lines above the prompt')
  expect.soft(before.samples[0]!.rgb, 'Explicit ANSI black').toEqual([0, 0, 0])
  await page.keyboard.press('Control+l')
  await expect.poll(() => screen(page)).toBe(PROMPT)
  await samplePrompt(page, 'After Ctrl+L')
}

test('cold Console keeps the background below the first Bash prompt and on redraw', async ({
  playwright,
  browserName,
  launchOptions,
  baseURL,
}) => {
  test.setTimeout(180_000)
  await withPersistentContext(
    playwright[browserName],
    { ...launchOptions, baseURL, viewport: VIEWPORT, deviceScaleFactor: DENSITY },
    async (context) => checkBackground(await context.newPage()),
    WorkspaceProfile.Cold,
  )
})
