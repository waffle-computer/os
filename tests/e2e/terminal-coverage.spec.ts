import { expect } from '@playwright/test'
import { LayoutMode } from '../../src/wm'
import { command } from './console'
import { FIRST_TERMINAL, openDesktop, openTerminalWindow, windowFrame } from './desktop'
import { screen, test } from './workspace'

test('stacked terminals only composite exposed canvases and reveal live content on focus', async ({
  page,
}) => {
  // The cascade runs out of room after the first window. Every following frame lands on the same spot.
  await page.setViewportSize({ width: 700, height: 530 })
  const desktop = await openDesktop(page)
  await command(page, 'echo first', 'first')
  const second = await openTerminalWindow(page, desktop)
  await command(page, 'echo second', 'second')
  const third = await openTerminalWindow(page, desktop)

  const painted = page.locator('.wos-terminal-window canvas:visible')
  await expect(painted).toHaveCount(1)
  await expect(windowFrame(page, third).locator('canvas')).toBeVisible()
  const revealed = await windowFrame(page, second).evaluate((frame) => {
    frame.querySelector('textarea')!.focus({ preventScroll: true })
    return getComputedStyle(frame.querySelector('canvas')!).visibility
  })
  expect(revealed).toBe('visible')
  await expect(painted).toHaveCount(1)
  expect(await screen(page)).toContain('second')
  await windowFrame(page, FIRST_TERMINAL).locator('textarea').focus()
  await expect(painted).toHaveCount(2)
  expect(await screen(page)).toContain('first')

  await desktop.evaluate((d, layout) => d.setLayoutMode(layout), LayoutMode.Scrolling)
  await expect(painted).toHaveCount(3)
})
