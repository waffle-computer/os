import { expect, type Page } from '@playwright/test'
import { current, open } from './workspace'

export async function screen(page: Page) {
  return page.evaluate(async () => {
    const url = performance
      .getEntriesByType('resource')
      .find((entry) => /\/assets\/desktop-.*\.js$/.test(entry.name))?.name
    if (!url) return ''
    const { visibleLines } = (await import(url)) as { visibleLines(): readonly string[] }
    return visibleLines()
      .map((line) => line.trimEnd())
      .join('\n')
      .trimEnd()
  })
}

export async function start(page: Page) {
  await open(page)
  await expect
    .poll(() => screen(page))
    .toContain("Waffle OS  ·  Command launcher\nTry ls, python3 -c 'print(6 * 7)' or help\n~ $")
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
