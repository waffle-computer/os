import { expect, type Page } from '@playwright/test'
import { current, open, screen } from './workspace'

export { screen }

export async function start(page: Page) {
  await open(page)
  await expect.poll(() => screen(page)).toContain('Waffle OS · Type help for commands\n~ $')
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
