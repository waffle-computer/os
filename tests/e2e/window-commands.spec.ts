import { expect, type Page } from '@playwright/test'
import { LayoutConst, LayoutMode, type LayoutModeValue, type WindowRect } from '../../src/wm'
import { installBinary, screen, submit } from './console'
import {
  FIRST_TERMINAL,
  focusWindow,
  openDesktop,
  openTerminalWindow,
  windowFrame,
} from './desktop'
import { openTerminals, PHONE, snapshot } from './phone'
import { buildWaylandResizableGuestWasm } from './wayland-resizable'
import { test } from './workspace'

type Desktop = Awaited<ReturnType<typeof openDesktop>>

const CLIENT = '/home/user/wl-resizable'
/** Between two tiles, and between tiles and the edge of the desktop. */
const GAP = LayoutConst.DesktopGapPx

const announcement = (page: Page) => page.locator('.wos-wm-announcement')
const press = (page: Page, key: string) => page.keyboard.press(`Alt+Shift+${key}`)

/** Where window `id` is once it stopped moving: opening and layout changes animate its position. */
async function rectOf(page: Page, id: string): Promise<WindowRect> {
  const frame = windowFrame(page, id)
  await expect.poll(() => frame.evaluate((el) => el.getAnimations().length)).toBe(0)
  const box = await frame.boundingBox()
  if (!box) throw new Error(`Window ${id} is not drawn`)
  const entries = Object.entries(box).map(([key, value]) => [key, Math.round(value)])
  return Object.fromEntries(entries) as WindowRect
}

/** The window is where `expected` says, once it has got there. */
async function expectRect(page: Page, id: string, expected: Partial<WindowRect>): Promise<void> {
  await expect.poll(() => rectOf(page, id)).toMatchObject(expected)
}

/** Opens a client that draws whatever size it is asked for, and returns its window's id. */
async function openClient(page: Page): Promise<string> {
  await installBinary(page, CLIENT, await buildWaylandResizableGuestWasm())
  await submit(page, CLIENT)
  await expect(page.locator('.wayland-window')).toBeVisible()
  const id = (await page.locator('.wayland-window').getAttribute('data-window-id'))!
  await expectClientFills(page, id)
  return id
}

/** The size the client's own canvas is drawn at, which only its answer to a configure changes. */
async function clientSize(page: Page): Promise<{ width: number; height: number }> {
  const box = (await page.locator('.wayland-canvas').boundingBox())!
  return { width: Math.round(box.width), height: Math.round(box.height) }
}

/** The client has drawn itself at the size of its window, title bar aside. */
async function expectClientFills(page: Page, id: string): Promise<void> {
  await expect
    .poll(async () => {
      const [frame, client] = [await rectOf(page, id), await clientSize(page)]
      return { width: frame.width - client.width, height: frame.height - client.height }
    })
    .toEqual({ width: 0, height: LayoutConst.TitleBarHeightPx })
}

async function setLayout(page: Page, desktop: Desktop, layout: LayoutModeValue): Promise<void> {
  await desktop.evaluate((d, mode) => d.setLayoutMode(mode), layout)
  // The frame that has the new layout also has every window in its new place.
  await expect(page.locator('.wos-wm')).toHaveAttribute('data-wm-mode', layout)
}

test('Scrolling: shortcuts move a column and set its width, and say so', async ({ page }) => {
  const desktop = await openDesktop(page)
  const second = await openTerminalWindow(page, desktop)
  const client = await openClient(page)
  await setLayout(page, desktop, LayoutMode.Scrolling)
  const order = async () => (await snapshot(page)).windowIds
  expect(await order()).toEqual([FIRST_TERMINAL, second, client])
  await expectClientFills(page, client)
  const before = await clientSize(page)

  await press(page, 'ArrowLeft')
  await expect(announcement(page)).toHaveText(/^.+, 2 of 3$/)
  expect(await order()).toEqual([FIRST_TERMINAL, client, second])
  await press(page, 'ArrowLeft')
  await expect(announcement(page)).toHaveText(/^.+, 1 of 3$/)
  // It is where its place says, with the strip still on it, and no smaller or larger.
  await expectRect(page, client, { x: GAP })
  expect((await snapshot(page)).focusedId).toBe(client)
  expect(await clientSize(page)).toEqual(before)
  await press(page, 'ArrowLeft')
  await expect(announcement(page)).toHaveText(/^Nothing left of /)
  expect(await order()).toEqual([client, FIRST_TERMINAL, second])

  await press(page, 'Equal')
  await expect(announcement(page)).toHaveText(/, 67% wide$/)
  await expectClientFills(page, client)
  expect((await clientSize(page)).width).toBeGreaterThan(before.width)
  await press(page, 'Minus')
  await expect(announcement(page)).toHaveText(/, 50% wide$/)
  await expect.poll(() => clientSize(page)).toEqual(before)
  await press(page, 'BracketRight')
  await expect(announcement(page)).toHaveText('Not available in Scrolling')
})

test('Tiling: shortcuts swap tiles and move the divider beside one', async ({ page }) => {
  const desktop = await openDesktop(page)
  const client = await openClient(page)
  await setLayout(page, desktop, LayoutMode.Tiling)
  await expectClientFills(page, client)
  const [left, right] = [await rectOf(page, FIRST_TERMINAL), await rectOf(page, client)]
  expect(left.x + left.width + GAP).toBe(right.x)

  await press(page, 'ArrowLeft')
  await expect(announcement(page)).toHaveText(/ swapped with /)
  await expectRect(page, client, left)
  await expectRect(page, FIRST_TERMINAL, right)
  await press(page, 'ArrowUp')
  await expect(announcement(page)).toHaveText(/^Nothing above /)

  const before = await clientSize(page)
  await press(page, 'Equal')
  await expect(announcement(page)).toHaveText(/% wide$/)
  await expect.poll(async () => (await clientSize(page)).width).toBeGreaterThan(before.width)
  await expectClientFills(page, client)
  // Its neighbour gives up the room.
  const [wide, narrow] = [await rectOf(page, client), await rectOf(page, FIRST_TERMINAL)]
  expect(wide.x + wide.width + GAP).toBe(narrow.x)
  expect(narrow.x + narrow.width).toBe(right.x + right.width)
  await press(page, 'Minus')
  await expectRect(page, client, left)
  await expect.poll(() => clientSize(page)).toEqual(before)

  // A filled window covers the others, so nothing moves under it.
  await press(page, 'KeyM')
  await expect(windowFrame(page, client)).toHaveClass(/is-maximized/)
  await press(page, 'ArrowRight')
  await expect(announcement(page)).toHaveText(/^Not available while a window is maximized/)
  await press(page, 'KeyM')
  await expectRect(page, client, left)
})

test('Floating: shortcuts move a window by a step and its edges one at a time', async ({
  page,
}) => {
  const desktop = await openDesktop(page)
  const client = await openClient(page)
  const start = await rectOf(page, client)
  const drawn = await clientSize(page)
  for (const [key, dx, dy, says] of [
    ['ArrowLeft', -64, 0, / moved left$/],
    ['ArrowUp', -64, -64, / moved up$/],
    ['ArrowRight', 0, -64, / moved right$/],
    ['ArrowDown', 0, 0, / moved down$/],
  ] as const) {
    await press(page, key)
    await expect(announcement(page)).toHaveText(says)
    await expectRect(page, client, { ...start, x: start.x + dx, y: start.y + dy })
  }
  expect(await clientSize(page)).toEqual(drawn)

  await press(page, 'Equal')
  await expect
    .poll(() => clientSize(page))
    .toEqual({ width: drawn.width + 64, height: drawn.height })
  await press(page, 'BracketLeft')
  const sized = { width: drawn.width + 64, height: drawn.height - 64 }
  await expect.poll(() => clientSize(page)).toEqual(sized)
  // Its top left corner stays.
  await expectRect(page, client, { x: start.x, y: start.y, width: start.width + 64 })
  await expect(announcement(page)).toHaveText(/% tall$/)

  // The focused window is the one that moves.
  await focusWindow(page, desktop, FIRST_TERMINAL)
  const terminal = await rectOf(page, FIRST_TERMINAL)
  await press(page, 'ArrowRight')
  await expectRect(page, FIRST_TERMINAL, { x: terminal.x + 64, y: terminal.y })
  await expectRect(page, client, { x: start.x, y: start.y })
})

/** Presses Option+Shift+`code`, which types `typed` on a Mac unless the page takes the key. */
const pressOption = (page: Page, code: string, typed: string) =>
  page.evaluate(
    ([code, key]) => {
      const target = document.activeElement!
      const held = { code, key, altKey: true, shiftKey: true, bubbles: true, cancelable: true }
      if (target.dispatchEvent(new KeyboardEvent('keydown', held))) {
        document.execCommand('insertText', false, key)
      }
      target.dispatchEvent(new KeyboardEvent('keyup', held))
    },
    [code, typed] as const,
  )

test('on a Mac, Option types ] { } | and the US layout has its shortcuts', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel' })
  })
  await openDesktop(page)
  await page.keyboard.type('echo x')
  await pressOption(page, 'Minus', ']')
  await pressOption(page, 'BracketLeft', '{')
  await pressOption(page, 'BracketRight', '}')
  await pressOption(page, 'KeyL', '|')
  await page.keyboard.type('y')
  await expect.poll(() => screen(page)).toMatch(/ \$ echo x\]\{\}\|y$/)
  await expect(announcement(page)).toHaveText('')

  const start = await rectOf(page, FIRST_TERMINAL)
  await pressOption(page, 'Minus', '—')
  await expect(announcement(page)).toHaveText(/% wide$/)
  await expectRect(page, FIRST_TERMINAL, { ...start, width: start.width - 64 })
  await page.keyboard.type('z')
  await expect.poll(() => screen(page)).toMatch(/ \$ echo x\]\{\}\|yz$/)
})

test.describe('on a phone', () => {
  test.use(PHONE)

  test('shortcuts move the app on the screen along the others', async ({ page }) => {
    await openDesktop(page)
    await openTerminals(page, 3)
    const shown = page.locator('.wos-win:visible')
    await press(page, 'ArrowLeft')
    await expect(announcement(page)).toHaveText(/^.+, 2 of 3$/)
    const { windowIds, focusedId } = await snapshot(page)
    expect(windowIds).toEqual([FIRST_TERMINAL, 'terminal-3', 'terminal-2'])
    expect(focusedId).toBe('terminal-3')
    await expect(shown).toHaveCount(1)
    await expect(shown).toHaveAttribute('data-window-id', 'terminal-3')
    await press(page, 'Equal')
    await expect(announcement(page)).toHaveText('Not available on a phone')
  })
})
