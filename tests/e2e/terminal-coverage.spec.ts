import { expect, type Locator } from '@playwright/test'
import { LayoutMode } from '../../src/wm'
import { command, rendered } from './console'
import { FIRST_TERMINAL, openDesktop, openTerminalWindow, rectOf, windowFrame } from './desktop'
import { expectNoDrag, take } from './drag'
import { raw } from './raw'
import { screen, test } from './workspace'

// Let the browser serialize the desktop's theme colors and shadows, including at fractional zoom.
async function desktopChrome(frame: Locator) {
  return frame.evaluate((el) => {
    const sample = document.createElement('div')
    sample.style.cssText = `
      position: absolute;
      background: var(--paper);
      outline: 1px solid var(--border);
      color: var(--focus);
      box-shadow: 0 9px 24px #09071735, 0 1px 3px #0002;
    `
    el.append(sample)
    const style = getComputedStyle(sample)
    const { backgroundColor, outlineColor, outlineWidth, color, boxShadow } = style
    sample.style.boxShadow = '0 18px 50px #06021650, 0 3px 10px #03041745'
    const focused = style.boxShadow
    sample.remove()
    return { backgroundColor, outlineColor, outlineWidth, color, rear: boxShadow, focused }
  })
}

async function expectRear(frame: Locator) {
  const expected = await desktopChrome(frame)
  await expect(frame).toHaveCSS('box-shadow', expected.rear)
  await expect(frame).toHaveCSS('outline-color', expected.outlineColor)
  await expect(frame).toHaveCSS('outline-width', expected.outlineWidth)
  await expect(frame).toHaveCSS('border-radius', '11px')
  await expect(frame).toHaveCSS('background-color', expected.backgroundColor)
  await expect(frame.locator('.wos-win-bar')).toHaveCSS('will-change', 'transform')
  const body = frame.locator('.wos-win-body')
  // The desktop draws the rounded frame. The default window manager's fills stay off.
  expect(await body.evaluate((el) => getComputedStyle(el, '::after').display)).toBe('none')
  expect(await body.evaluate((el) => getComputedStyle(el, '::before').display)).toBe('none')
  await expect(frame.locator('.wos-terminal-mount')).toHaveCSS(
    'background-color',
    'rgba(0, 0, 0, 0)',
  )
  await expect(frame.locator('.ghostty-webgpu')).toHaveCSS(
    'background-color',
    'rgba(26, 27, 38, 0)',
  )
  await expect(frame.locator('canvas')).toBeVisible()
}

test('a raised terminal keeps its grid in place and takes the shadow with it', async ({ page }) => {
  // Leave a strip of each window exposed when the other comes to the front.
  await page.setViewportSize({ width: 1024, height: 650 })
  const desktop = await openDesktop(page)
  const first = windowFrame(page, FIRST_TERMINAL)
  const grid = first.locator('canvas')
  await rectOf(page, FIRST_TERMINAL)
  const before = await grid.boundingBox()
  const second = windowFrame(page, await openTerminalWindow(page, desktop))
  await expectRear(first)
  expect(await grid.boundingBox()).toEqual(before)

  const expected = await desktopChrome(first)
  await take(page, FIRST_TERMINAL)
  await expect(first).toHaveCSS('box-shadow', expected.focused)
  await expectRear(second)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expectNoDrag(page)
  await expect(first).toHaveCSS('outline-color', expected.color)
  const stroke = await first.evaluate((frame) => {
    const { borderTopColor, borderTopWidth, borderTopLeftRadius } = getComputedStyle(
      frame,
      '::after',
    )
    return { borderTopColor, borderTopWidth, borderTopLeftRadius }
  })
  expect(stroke).toEqual({
    borderTopColor: expected.color,
    borderTopWidth: '1px',
    borderTopLeftRadius: '11px',
  })
  await expect(first).toHaveCSS('box-shadow', expected.focused)
  expect(await grid.boundingBox()).toEqual(before)
})

test('fractional zoom keeps the grid and PTY stable behind other windows', async ({ page }) => {
  // At 150% a 672px frame is one rounded border pixel away from losing a column.
  await page.setViewportSize({ width: 720, height: 530 })
  const desktop = await openDesktop(page)
  await page.addStyleTag({ content: '.wos-terminal-window { zoom: 1.5 }' })
  const second = windowFrame(page, await openTerminalWindow(page, desktop))
  await raw(page)
  const initial = await screen(page)
  const canvas = second.locator('canvas')
  const grid = async () => {
    await rendered(page)
    return canvas.evaluate((el: HTMLCanvasElement) => [el.width, el.height])
  }
  const before = await grid()

  await windowFrame(page, FIRST_TERMINAL).locator('textarea').focus()
  await expectRear(second)
  const rear = await grid()
  await second.locator('textarea').focus()
  const raised = await grid()
  await openTerminalWindow(page, desktop)
  await expect(canvas).toBeHidden()
  const covered = await grid()
  await second.locator('textarea').focus()
  await expect(canvas).toBeVisible()
  const uncovered = await grid()

  // The guest prints its PTY size on every SIGWINCH, even if it changes back before focus.
  await page.keyboard.press('z')
  await expect.poll(() => screen(page)).toMatch(/122$/)
  expect(await screen(page)).toBe(`${initial}\n122`)
  expect([rear, raised, covered, uncovered]).toEqual([before, before, before, before])
})

test('stacked terminals only paint exposed frames and reveal live content on focus', async ({
  page,
}) => {
  // Below 720px the taller bars leave the first window sticking out under the stack.
  await page.setViewportSize({ width: 720, height: 530 })
  const desktop = await openDesktop(page)
  await command(page, 'echo first', 'first')
  const second = await openTerminalWindow(page, desktop)
  await command(page, 'echo second', 'second')
  const third = await openTerminalWindow(page, desktop)

  const painted = page.locator('.wos-terminal-window canvas:visible')
  await expect(painted).toHaveCount(1)
  await expect(windowFrame(page, third).locator('canvas')).toBeVisible()
  const back = windowFrame(page, second)
  await expect(back).toHaveCSS('opacity', '0')
  await expect(back.locator('.wos-win-bar')).toHaveCSS('will-change', 'auto')
  const body = back.locator('.wos-win-body')
  expect(await body.evaluate((el) => getComputedStyle(el, '::before').willChange)).toBe('auto')
  const revealed = await back.evaluate((frame) => {
    frame.querySelector('textarea')!.focus({ preventScroll: true })
    return getComputedStyle(frame.querySelector('canvas')!).visibility
  })
  expect(revealed).toBe('visible')
  await expect(back).toHaveCSS('opacity', '1')
  await expect(painted).toHaveCount(1)
  expect(await screen(page)).toContain('second')
  await windowFrame(page, FIRST_TERMINAL).locator('textarea').focus()
  await expect(painted).toHaveCount(2)
  expect(await screen(page)).toContain('first')

  await desktop.evaluate((d, layout) => d.setLayoutMode(layout), LayoutMode.Scrolling)
  await expect(painted).toHaveCount(3)
})
