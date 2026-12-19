import { expect, type Page } from '@playwright/test'
import { LayoutMode } from '../../src/wm'
import { command, submit } from './console'
import {
  FIRST_TERMINAL,
  focusWindow,
  openDesktop,
  openTerminalWindow,
  windowFrame,
} from './desktop'
import { openWithoutTerminal } from './early'
import { freeMemories } from './memories'
import { current, ready, screen, test } from './workspace'

async function closeWindow(page: Page, id: string) {
  await windowFrame(page, id).locator('.wos-win-close').click()
  await expect(windowFrame(page, id)).toHaveCount(0)
}

/** The memories left once a finished command's last Worker is gone. */
async function steadyFreeMemories(page: Page): Promise<number> {
  let last = -1
  await expect
    .poll(async () => {
      const before = last
      last = await freeMemories(page)
      return last === before
    })
    .toBe(true)
  return last
}

test('a terminal window costs one WebAssembly memory and gives it back', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Only Chromium allows few enough memories to count.')
  test.setTimeout(120_000)
  const desktop = await openDesktop(page)
  const session = await current(page)
  await session.evaluate((s) => s.console.ready)
  const before = await steadyFreeMemories(page)

  const opened: string[] = []
  for (let count = 0; count < 4; count++) opened.push(await openTerminalWindow(page, desktop))
  await expect.poll(() => freeMemories(page)).toBe(before - opened.length)

  for (const id of opened.toReversed()) await closeWindow(page, id)
  await expect.poll(() => freeMemories(page)).toBe(before)
})

test('the first terminal requests its renderer before the emulator has loaded', async ({
  page,
}) => {
  const renderer = page.waitForRequest('**/assets/renderer-*.js')
  const emulator = await openWithoutTerminal(page)
  await renderer
  emulator.release()
  await ready(page)
})

test('terminals on one emulator keep their own screens', async ({ page }) => {
  test.setTimeout(180_000)
  const desktop = await openDesktop(page)
  // Side by side, so that a click reaches either window.
  await desktop.evaluate((d, layout) => d.setLayoutMode(layout), LayoutMode.Tiling)
  await command(page, 'echo first', 'first')
  const untouched = await screen(page)

  // Enough output to grow the emulator's memory, then modes a full-screen program leaves set.
  const second = await openTerminalWindow(page, desktop)
  await submit(page, 'seq 1 100000')
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/\n99999\n100000\n~ \$$/)
  await submit(page, String.raw`printf '\033[?1049h\033[31msecond'`)
  await expect.poll(() => screen(page)).toContain('second')

  await focusWindow(page, desktop, FIRST_TERMINAL)
  expect(await screen(page)).toBe(untouched)

  // Both print at once. Each keeps its own lines.
  await focusWindow(page, desktop, second)
  await submit(page, String.raw`printf '\033[?1049l\033[0m'; clear; seq 1 50000 | sed s/^/b/`)
  await focusWindow(page, desktop, FIRST_TERMINAL)
  await submit(page, 'clear; seq 1 50000 | sed s/^/a/')
  const tail = (letter: string) => new RegExp(`(^|\\n)${letter}49999\\n${letter}50000\\n~ \\$$`)
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(tail('a'))
  expect(await screen(page)).not.toContain('b')
  await focusWindow(page, desktop, second)
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(tail('b'))
  expect(await screen(page)).not.toContain('a')

  // Closing one leaves the other as it was, and the next one starts empty.
  await closeWindow(page, second)
  await focusWindow(page, desktop, FIRST_TERMINAL)
  expect(await screen(page)).toMatch(tail('a'))
  await command(page, 'echo still here', 'still here')
  await openTerminalWindow(page, desktop)
  expect(await screen(page)).toBe('~ $')
})
