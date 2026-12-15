import { expect, type Page } from '@playwright/test'
import { command, paste, screen, submit } from './console'
import { raw } from './raw'
import { halted, open, test } from './workspace'

test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })

const keys = (page: Page) => page.getByRole('group', { name: 'Terminal keys' })
const button = (page: Page, name: string) => keys(page).getByRole('button', { name, exact: true })
const input = (page: Page) => page.getByLabel('Waffle OS terminal', { exact: true })

async function tap(page: Page, name: string) {
  await button(page, name).tap()
  await expect(input(page)).toBeFocused()
}

test.beforeEach(async ({ page }) => {
  await open(page)
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
  await expect(keys(page)).toBeVisible()
})

test('touch keys fit a scrollable row and send application cursor codes to the guest', async ({
  page,
}) => {
  const log = await screen(page)
  expect(log.match(/^ ?[▀▄█]{10,12}/gm)).toHaveLength(5)
  expect(log).toContain('waffle-computer/os')
  expect(log).toContain('Welcome to Waffle OS (wasm32-wasi)')
  const row = await keys(page).boundingBox()
  expect(await page.locator('#terminal').boundingBox()).toEqual({
    x: 0,
    y: 0,
    width: 390,
    height: row!.y,
  })
  expect(row!.y + row!.height).toBe(844)
  const sizes = await keys(page)
    .getByRole('button')
    .evaluateAll((items) =>
      items.map((item) => {
        const { width, height } = item.getBoundingClientRect()
        return Math.min(width, height)
      }),
    )
  expect(sizes).toHaveLength(9)
  expect(Math.min(...sizes)).toBeGreaterThanOrEqual(44)
  expect(await keys(page).evaluate((row) => row.scrollWidth > row.clientWidth)).toBe(true)
  await raw(page)
  for (const key of ['Esc', 'Tab', '↑', '↓', '←', '→', 'Ctrl-C', 'Ctrl-D']) await tap(page, key)
  const expected = '\x1b\t\x1bOA\x1bOB\x1bOD\x1bOC\x03\x04'
  const decimal = Array.from(expected, (char) => String(char.charCodeAt(0)).padStart(3, '0'))
  await expect.poll(async () => (await screen(page)).replace(/\s/g, '')).toContain(decimal.join(''))
  await page.keyboard.press('q')
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
})

test('Ctrl consumes one letter, preserving IME composition and clipboard contents', async ({
  page,
}) => {
  await page.keyboard.type('echo ')
  await tap(page, 'Ctrl')
  const ctrl = button(page, 'Ctrl')
  await expect(ctrl).toHaveAttribute('aria-pressed', 'true')
  await input(page).evaluate((element) => {
    element.dispatchEvent(new CompositionEvent('compositionstart'))
    element.dispatchEvent(
      new InputEvent('input', { data: 'c', isComposing: true, inputType: 'insertCompositionText' }),
    )
    element.dispatchEvent(new CompositionEvent('compositionend', { data: 'c' }))
  })
  await paste(page, 'd')
  await expect.poll(() => screen(page)).toMatch(/echo cd$/)
  await expect(ctrl).toHaveAttribute('aria-pressed', 'true')
  await input(page).evaluate((element) => {
    const edit = { data: 'c', inputType: 'insertText' }
    element.dispatchEvent(new InputEvent('beforeinput', edit))
    element.dispatchEvent(new InputEvent('input', edit))
  })
  await expect(ctrl).toHaveAttribute('aria-pressed', 'false')
  await expect.poll(() => screen(page)).toMatch(/\^C\n~ \$$/)
  await page.keyboard.type('wd')
  await tap(page, 'Ctrl')
  await page.keyboard.press('a')
  await expect(ctrl).toHaveAttribute('aria-pressed', 'false')
  await submit(page, 'p')
  await expect.poll(() => screen(page)).toContain('pwd\n/home/user\n~ $')
  await tap(page, '↑')
  await expect.poll(() => screen(page)).toMatch(/pwd$/)
  await tap(page, 'Ctrl-C')
  await expect.poll(() => screen(page)).toMatch(/user\n\^C\n~ \$$/)
  await command(page, 'echo c', 'c')
  await button(page, 'Ctrl-D').tap()
  await halted(page)
})

test('the row follows the visible keyboard edge without tracking pinch zoom', async ({ page }) => {
  const bounds = () =>
    page.locator('main').evaluate((main) => {
      const { top, height } = main.getBoundingClientRect()
      return { top, height }
    })
  const resize = (height: number, offsetTop: number, scale: number) =>
    page.evaluate(
      ({ height, offsetTop, scale }) => {
        const viewport = window.visualViewport!
        Object.defineProperties(viewport, {
          height: { value: height, configurable: true },
          offsetTop: { value: offsetTop, configurable: true },
          scale: { value: scale, configurable: true },
        })
        viewport.dispatchEvent(new Event(offsetTop ? 'scroll' : 'resize'))
      },
      { height, offsetTop, scale },
    )
  await resize(400, 0, 1)
  expect(await bounds()).toEqual({ top: 0, height: 400 })
  await resize(400, 50, 1)
  expect(await bounds()).toEqual({ top: 50, height: 400 })
  expect(await keys(page).evaluate((row) => row.getBoundingClientRect().bottom)).toBe(450)
  await resize(240, 100, 2)
  expect(await bounds()).toEqual({ top: 50, height: 400 })
  await resize(844, 0, 1)
  expect(await bounds()).toEqual({ top: 0, height: 844 })
})

test('the touch interrupt cancels a pending reset and returns to editing', async ({ page }) => {
  await command(page, 'touch safe')
  await submit(page, 'reset')
  await expect.poll(() => screen(page)).toMatch(/\[y\/N\]$/)
  await page.keyboard.type('y')
  await tap(page, 'Ctrl-C')
  await expect.poll(() => screen(page)).toMatch(/\^C\n~ \$$/)
  await command(page, 'ls', 'safe')
})

test('touch tap defers terminal focus to pointerup without premature pointerdown focus or mousedown blur', async ({
  page,
}) => {
  const result = await page.evaluate(() => {
    const terminal = document.querySelector<HTMLElement>('#terminal')!
    const canvas = document.querySelector<HTMLCanvasElement>('.ghostty-webgpu-canvas')!
    const textarea = document.querySelector<HTMLTextAreaElement>('.ghostty-webgpu-input')!
    const keyButton = document.querySelector<HTMLButtonElement>('#keys button')!
    const box = canvas.getBoundingClientRect()
    const x = box.left + box.width / 2
    const y = box.top + box.height / 2

    const makeTouch = (type: string, clientY: number, pointerId: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId,
        pointerType: 'touch',
        isPrimary: true,
        buttons: type === 'pointerup' ? 0 : 1,
        clientX: x,
        clientY,
      })

    textarea.blur()
    let focusEvents = 0
    const onFocus = () => {
      focusEvents++
    }
    textarea.addEventListener('focus', onFocus)

    try {
      // Touch pointerdown must NOT steal focus ahead of ghostty-webgpu's pointerup tap handler.
      canvas.dispatchEvent(makeTouch('pointerdown', y, 11))
      const activeAfterDown = document.activeElement === textarea
      const focusAfterDown = focusEvents

      // Completing the tap focuses textarea on pointerup; compatibility mousedown must be prevented.
      canvas.dispatchEvent(makeTouch('pointerup', y, 11))
      const activeAfterUp = document.activeElement === textarea
      const focusAfterUp = focusEvents

      const canvasMouseDown = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
      })
      canvas.dispatchEvent(canvasMouseDown)
      const activeAfterCanvasMouseDown = document.activeElement === textarea

      // Compatibility mousedown on terminal padding or accessory buttons must not blur textarea.
      const padMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
      terminal.dispatchEvent(padMouseDown)
      const keyMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
      keyButton.dispatchEvent(keyMouseDown)

      // A touch scroll pan while blurred must never focus the textarea.
      textarea.blur()
      canvas.dispatchEvent(makeTouch('pointerdown', y, 12))
      canvas.dispatchEvent(makeTouch('pointermove', y - 48, 12))
      canvas.dispatchEvent(makeTouch('pointerup', y - 48, 12))
      const activeAfterPan = document.activeElement === textarea

      // Tapping terminal padding focuses via click (after pointerdown/pointerup).
      terminal.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      const activeAfterPadClick = document.activeElement === textarea

      return {
        activeAfterDown,
        focusAfterDown,
        activeAfterUp,
        focusAfterUp,
        canvasMouseDownPrevented: canvasMouseDown.defaultPrevented,
        activeAfterCanvasMouseDown,
        padMouseDownPrevented: padMouseDown.defaultPrevented,
        keyMouseDownPrevented: keyMouseDown.defaultPrevented,
        activeAfterPan,
        activeAfterPadClick,
      }
    } finally {
      textarea.removeEventListener('focus', onFocus)
    }
  })

  expect(result).toEqual({
    activeAfterDown: false,
    focusAfterDown: 0,
    activeAfterUp: true,
    focusAfterUp: 1,
    canvasMouseDownPrevented: true,
    activeAfterCanvasMouseDown: true,
    padMouseDownPrevented: true,
    keyMouseDownPrevented: true,
    activeAfterPan: false,
    activeAfterPadClick: true,
  })
  await expect(input(page)).toBeFocused()
  await command(page, 'echo TOUCH_TAP_OK', 'TOUCH_TAP_OK')
})
