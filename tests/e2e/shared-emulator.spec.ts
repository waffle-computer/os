import { expect, type Page } from '@playwright/test'
import { FIRST_FILES_ID } from '../../src/early/contract'
import { LayoutMode } from '../../src/wm'
import { command, submit } from './console'
import {
  FIRST_TERMINAL,
  focusWindow,
  openDesktop,
  openTerminalWindow,
  windowFrame,
} from './desktop'
import { closeButton } from './desktop-controls'
import { TERMINAL_WASM } from './early'
import { holdAsset, waitForAsset } from './held-asset'
import { freeMemories } from './memories'
import { navigate } from './navigation'
import { current, ready, screen, test } from './workspace'

async function closeWindow(page: Page, id: string) {
  await closeButton(windowFrame(page, id)).click()
  await expect(windowFrame(page, id)).toHaveCount(0)
}

const WINDOWS = 4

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

async function openAndClose(page: Page, desktop: Awaited<ReturnType<typeof openDesktop>>) {
  const opened: string[] = []
  for (let count = 0; count < WINDOWS; count++) opened.push(await openTerminalWindow(page, desktop))
  for (const id of opened.toReversed()) await closeWindow(page, id)
}

test('terminal windows that were closed keep no WebAssembly memory', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Only Chromium allows few enough memories to count.')
  test.setTimeout(180_000)
  const desktop = await openDesktop(page)
  const session = await current(page)
  await session.evaluate((s) => s.firstShell!.ready)
  // The kernel keeps some memories of ended programs for the next ones, and the first round fills
  // that reserve. From then on the same reserve serves every round.
  await openAndClose(page, desktop)
  const before = await steadyFreeMemories(page)

  for (let round = 0; round < 3; round++) await openAndClose(page, desktop)
  // A Worker collects its garbage only now and then, so a round can seem to cost memories that a
  // later one gives back. Lost ones never come back, and each further round would lose more.
  const afterAnotherRound = async () => {
    await openAndClose(page, desktop)
    return freeMemories(page)
  }
  await expect.poll(afterAnotherRound, { timeout: 90_000 }).toBeGreaterThanOrEqual(before)
})

test('the first terminal requests its renderer before the emulator has loaded', async ({
  page,
}) => {
  const renderer = await holdAsset(page, '**/assets/renderer-*.js')
  const emulator = await holdAsset(page, TERMINAL_WASM)
  try {
    await navigate(page, '/?boot=menu')
    // Remove the preload list before selection so these requests must come from the terminal.
    await page.locator('#' + FIRST_FILES_ID).evaluate((list) => list.remove())
    await page.getByRole('button', { name: /Boot Desktop \(GUI\)/ }).click()
    await waitForAsset(page, emulator)
    await waitForAsset(page, renderer)
    // Neither renderer code nor the emulator may block the field that accepts startup typing.
    await expect(page.getByLabel('Terminal input', { exact: true })).toBeFocused()
  } finally {
    renderer.release()
    emulator.release()
  }
  await ready(page)
})

test('terminals on one emulator keep their own screens', async ({ page }) => {
  test.setTimeout(180_000)
  const desktop = await openDesktop(page)
  // Side by side, so that a click reaches either window.
  await desktop.evaluate((d, layout) => d.setLayoutMode(layout), LayoutMode.Tiling)
  // The second tile takes half of the first one, which wraps its long lines again.
  const second = await openTerminalWindow(page, desktop)
  await focusWindow(page, desktop, FIRST_TERMINAL)
  await command(page, 'echo first', 'first')
  const untouched = await screen(page)

  // Enough output to grow the emulator's memory, then modes a full-screen program leaves set.
  await focusWindow(page, desktop, second)
  await submit(page, 'seq 1 100000')
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/\n99999\n100000\n\n~ ❯$/)
  await submit(page, String.raw`printf '\033[?1049h\033[31msecond'`)
  await expect.poll(() => screen(page)).toContain('second')

  await focusWindow(page, desktop, FIRST_TERMINAL)
  expect(await screen(page)).toBe(untouched)

  // Both shells wait for Enter halfway through, even if one prints its first burst immediately.
  const bursts = (letter: string) =>
    String.raw`clear; printf '${letter}%d\n' {1..1250}; read -r; printf '${letter}%d\n' {1251..2500}`
  await focusWindow(page, desktop, second)
  await submit(page, String.raw`printf '\033[?1049l\033[0m'; ${bursts('b')}`)
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/\nb1249\nb1250$/)
  const pausedB = await screen(page)
  expect(pausedB).not.toContain('a')

  await focusWindow(page, desktop, FIRST_TERMINAL)
  await submit(page, bursts('a'))
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/\na1249\na1250$/)
  const pausedA = await screen(page)
  expect(pausedA).not.toContain('b')

  // Each screen survives the other terminal printing. Release both before waiting for either.
  await focusWindow(page, desktop, second)
  expect(await screen(page)).toBe(pausedB)
  await page.keyboard.press('Enter')
  await focusWindow(page, desktop, FIRST_TERMINAL)
  expect(await screen(page)).toBe(pausedA)
  await page.keyboard.press('Enter')

  const tail = (letter: string) => new RegExp(`(^|\\n)${letter}2499\\n${letter}2500\\n\\n~ ❯$`)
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
  expect(await screen(page)).toBe('\n~ ❯')
})
