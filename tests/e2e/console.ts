import { expect, type Page } from '@playwright/test'
import { current, open, screen } from './workspace'

export { screen }

export async function start(page: Page) {
  await open(page)
  await expect.poll(() => screen(page)).toContain('Welcome to Waffle OS (wasm32-wasi)\n~ $')
}

export async function submit(page: Page, line: string) {
  await page.keyboard.type(line)
  await page.keyboard.press('Enter')
}

export async function command(page: Page, line: string, output = '') {
  await submit(page, line)
  const ending = ['~ $ ' + line, output, '~ $'].filter(Boolean).join('\n')
  await expect.poll(() => screen(page), { timeout: 120_000 }).toContain(ending)
}

export async function paste(page: Page, value: string) {
  await page.evaluate((text) => {
    const data = new DataTransfer()
    data.setData('text/plain', text)
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: data })
    document.activeElement!.dispatchEvent(event)
  }, value)
}

export async function cat(page: Page) {
  await submit(page, 'cat')
  const session = await current(page)
  await expect.poll(() => session.evaluate((s) => s.attached)).toBe(true)
}

export async function installBinary(page: Page, path: string, bytes: Uint8Array): Promise<void> {
  const session = await current(page)
  await session.evaluate(
    (s, args) =>
      s.runtime.filesystem.writeFile(args.path, new Uint8Array(args.bytes), { mode: 0o755 }),
    { path, bytes: Array.from(bytes) },
  )
}

export async function sampleCanvasPixel(
  page: Page,
  selector: string,
  x: number,
  y: number,
): Promise<number[]> {
  return page.evaluate(
    ({ sel, px, py }) => {
      const canvas = document.querySelector<HTMLCanvasElement>(sel)
      if (!canvas || canvas.width === 0 || canvas.height === 0) return [0, 0, 0, 0]
      const probe = document.createElement('canvas')
      probe.width = canvas.width
      probe.height = canvas.height
      const ctx = probe.getContext('2d')!
      ctx.drawImage(canvas, 0, 0)
      return Array.from(ctx.getImageData(px, py, 1, 1).data)
    },
    { sel: selector, px: x, py: y },
  )
}
