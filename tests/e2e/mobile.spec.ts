import { expect, type Page } from '@playwright/test'
import { ctrlLetters } from '../ctrl-letters'
import { command, paste, screen, submit } from './console'
import { raw } from './raw'
import { SLOW_TAPS } from './touch'
import { emulateVisualViewport } from './viewport'
import { confirmBar, halted, open, test } from './workspace'

test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })
test.use(SLOW_TAPS)

const keys = (page: Page) => page.getByRole('group', { name: 'Terminal keys' })
const button = (page: Page, name: string) => keys(page).getByRole('button', { name, exact: true })
const input = (page: Page) => page.getByLabel('Waffle OS terminal', { exact: true })

async function tap(page: Page, name: string) {
  await button(page, name).tap()
  await expect(input(page)).toBeFocused()
}

test.beforeEach(async ({ page }) => {
  await open(page)
  await expect.poll(() => screen(page)).toMatch(/~ ❯$/)
  await expect(keys(page)).toBeVisible()
})

async function expectRawKeys(page: Page, expected: string) {
  const decimal = Array.from(expected, (char) => String(char.charCodeAt(0)).padStart(3, '0'))
  await expect.poll(async () => (await screen(page)).replace(/\s/g, '')).toContain(decimal.join(''))
  await page.keyboard.press('q')
  await expect.poll(() => screen(page)).toMatch(/~ ❯$/)
}

test('touch keys fit a scrollable row and send application cursor codes to the guest', async ({
  page,
}) => {
  const log = await screen(page)
  expect(log).toMatch(/waffle init: kernel/)
  expect(log).toContain(
    'Welcome to Waffle OS\n~ is your home in this browser.\nWrite and run Bash or Python.\nRun pkg list to see programs.\nType status for system commands.\n\n~ ❯',
  )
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
  await expectRawKeys(page, '\x1b\t\x1bOA\x1bOB\x1bOD\x1bOC\x03\x04')
})

async function touchLayoutKeys(page: Page) {
  for (const { press } of ctrlLetters) {
    await tap(page, 'Ctrl')
    await input(page).evaluate((element, key) => {
      const options = { ...key, bubbles: true, cancelable: true }
      element.dispatchEvent(new KeyboardEvent('keydown', options))
      element.dispatchEvent(new KeyboardEvent('keyup', options))
    }, press)
    await expect(button(page, 'Ctrl')).toHaveAttribute('aria-pressed', 'false')
  }
}

test('touch Ctrl sends Dvorak and AZERTY letters and keeps their positions for Kitty', async ({
  page,
}) => {
  test.setTimeout(180_000)
  await raw(page)
  await touchLayoutKeys(page)
  await expectRawKeys(page, ctrlLetters.map(({ legacy }) => legacy).join(''))

  // Ask for disambiguation and alternate keys while the guest has the terminal.
  await submit(page, String.raw`printf '\033[>5u'; ./raw; printf '\033[<u'`)
  await expect.poll(() => screen(page)).toMatch(/RAW\nsize \d+x\d+$/)
  await touchLayoutKeys(page)
  await expectRawKeys(page, ctrlLetters.map(({ alternate }) => alternate).join(''))
})

test('Ctrl consumes one letter, preserving IME composition and clipboard contents', async ({
  page,
}) => {
  await page.keyboard.type('echo ')
  await tap(page, 'Ctrl')
  const ctrl = button(page, 'Ctrl')
  await expect(ctrl).toHaveAttribute('aria-pressed', 'true')
  await input(page).evaluate((element) => {
    const field = element as HTMLTextAreaElement
    element.dispatchEvent(new CompositionEvent('compositionstart'))
    field.value = 'c'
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
    ;(element as HTMLTextAreaElement).value = 'c'
    element.dispatchEvent(new InputEvent('input', edit))
  })
  await expect(ctrl).toHaveAttribute('aria-pressed', 'false')
  await expect.poll(() => screen(page)).toMatch(/\^C\n\n~ ✗$/)
  await page.keyboard.type('wd')
  await tap(page, 'Ctrl')
  await page.keyboard.press('a')
  await expect(ctrl).toHaveAttribute('aria-pressed', 'false')
  await submit(page, 'p')
  await expect.poll(() => screen(page)).toContain('pwd\n/home/user\n\n~ ❯')
  await tap(page, '↑')
  await expect.poll(() => screen(page)).toMatch(/pwd$/)
  await tap(page, 'Ctrl-C')
  await expect.poll(() => screen(page)).toMatch(/user\n\n~ ❯ pwd\^C\n\n~ ✗$/)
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
    emulateVisualViewport(page, height, offsetTop, scale)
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

test('the touch interrupt cancels a pending reset confirmation and returns to editing', async ({
  page,
}) => {
  await command(page, 'touch safe')
  await submit(page, 'reset')
  const bar = confirmBar(page, 'reset-home')
  await expect(bar).toBeVisible()
  await tap(page, 'Ctrl-C')
  await expect(bar).toBeHidden()
  await expect.poll(() => screen(page)).toMatch(/~ ✗$/)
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

interface RootStripPoint {
  readonly x: number
  readonly y: number
}

const ROOT_STRIP_HEIGHTS = [861, 868, 875] as const
const ROOT_STRIP_WIDTH = 390
const MIN_STRIP_PX = 2

async function probeExposedRootStrip(page: Page): Promise<RootStripPoint | null> {
  return page.evaluate(async (minStripPx) => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const root = document.querySelector<HTMLElement>('.ghostty-webgpu')
    const canvas = document.querySelector<HTMLCanvasElement>('.ghostty-webgpu-canvas')
    if (!root || !canvas) return null
    const r = root.getBoundingClientRect()
    const c = canvas.getBoundingClientRect()
    const candidates: Array<{ x: number; y: number }> = []
    if (r.bottom - c.bottom >= minStripPx) {
      candidates.push({ x: c.left + c.width / 2, y: c.bottom + (r.bottom - c.bottom) / 2 })
    }
    if (r.right - c.right >= minStripPx) {
      candidates.push({ x: c.right + (r.right - c.right) / 2, y: c.top + c.height / 2 })
    }
    for (const point of candidates) {
      const outsideCanvas =
        point.x < c.left || point.x > c.right || point.y < c.top || point.y > c.bottom
      if (outsideCanvas && document.elementFromPoint(point.x, point.y) === root) {
        return point
      }
    }
    return null
  }, MIN_STRIP_PX)
}

async function findExposedRootStrip(page: Page): Promise<RootStripPoint> {
  for (const height of ROOT_STRIP_HEIGHTS) {
    await page.setViewportSize({ width: ROOT_STRIP_WIDTH, height })
    let found: RootStripPoint | null = null
    await expect
      .poll(async () => {
        const size = await page.evaluate(() => window.innerHeight)
        if (size !== height) return false
        found = await probeExposedRootStrip(page)
        return true
      })
      .toBe(true)
    if (found) return found
  }
  throw new Error('Could not find an exposed .ghostty-webgpu strip outside <canvas>')
}

async function blurAndVerifyRefocus(page: Page, action: () => Promise<void>) {
  await input(page).evaluate((el) => el.blur())
  await expect(input(page)).not.toBeFocused()
  await action()
  await expect(input(page)).toBeFocused()
}

test('tapping the exposed .ghostty-webgpu root strip keeps and restores terminal focus without mousedown blur', async ({
  page,
}) => {
  const point = await findExposedRootStrip(page)
  await expect(input(page)).toBeFocused()

  const synthetic = await page.evaluate(({ x, y }) => {
    const root = document.querySelector<HTMLElement>('.ghostty-webgpu')!
    const textarea = document.querySelector<HTMLTextAreaElement>('.ghostty-webgpu-input')!
    const sendTouch = (type: string, pointerId: number, dy = 0) =>
      root.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          clientX: x,
          clientY: y + dy,
          pointerId,
          pointerType: 'touch',
          isPrimary: true,
          buttons: type === 'pointerup' ? 0 : 1,
        }),
      )
    const sendMouseDown = () => {
      const event = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
      })
      root.dispatchEvent(event)
      return event.defaultPrevented
    }

    const focusedMouseDownPrevented = sendMouseDown()
    const activeAfterFocusedMouseDown = document.activeElement === textarea

    textarea.blur()
    sendTouch('pointerdown', 21)
    const activeAfterRootDown = document.activeElement === textarea
    sendTouch('pointerup', 21)
    const activeAfterRootUp = document.activeElement === textarea

    const compatMouseDownPrevented = sendMouseDown()
    const activeAfterCompatMouseDown = document.activeElement === textarea

    textarea.blur()
    sendTouch('pointerdown', 22)
    sendTouch('pointermove', 22, -48)
    sendTouch('pointerup', 22, -48)
    const activeAfterRootPan = document.activeElement === textarea

    return {
      hitTargetIsRoot: document.elementFromPoint(x, y) === root,
      focusedMouseDownPrevented,
      activeAfterFocusedMouseDown,
      activeAfterRootDown,
      activeAfterRootUp,
      compatMouseDownPrevented,
      activeAfterCompatMouseDown,
      activeAfterRootPan,
    }
  }, point)

  expect(synthetic).toEqual({
    hitTargetIsRoot: true,
    focusedMouseDownPrevented: true,
    activeAfterFocusedMouseDown: true,
    activeAfterRootDown: false,
    activeAfterRootUp: true,
    compatMouseDownPrevented: true,
    activeAfterCompatMouseDown: true,
    activeAfterRootPan: false,
  })

  await input(page).focus()
  await expect(input(page)).toBeFocused()
  await page.touchscreen.tap(point.x, point.y)
  await expect(input(page)).toBeFocused()
  await page.mouse.click(point.x, point.y)
  await expect(input(page)).toBeFocused()

  await blurAndVerifyRefocus(page, () => page.touchscreen.tap(point.x, point.y))
  await blurAndVerifyRefocus(page, () => page.mouse.click(point.x, point.y))

  await command(page, 'echo ROOT_STRIP_OK', 'ROOT_STRIP_OK')
})
