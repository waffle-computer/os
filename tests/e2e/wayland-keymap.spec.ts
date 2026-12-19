import { expect, type Page } from '@playwright/test'
import { mapKeyboardCodeToEvdev } from '../../src/wm'
import { XkbReader } from '../unit/compositor/xkb-reader'
import { installBinary, submit } from './console'
import { openDesktop } from './desktop'
import { buildWaylandInteractiveGuestWasm, TextField } from './wayland-interactive'
import { current, test } from './workspace'

const APP = '/home/user/wl-keys'
const LOG = '/home/user/keys.log'
const KEY = 'KeyX'
/** The app prints this for each press of the one key that it knows. */
const pressOf = (code: string) => `KEY_EVDEV_${mapKeyboardCodeToEvdev(code)}`
const KEYMAP_START = 'xkb_keymap {'
const NO_MODIFIERS = { depressed: 0, latched: 0, locked: 0, group: 0 }

/** Starts an app that prints its keymaps and each press of one key. */
async function openApp(page: Page, key: string): Promise<void> {
  await openDesktop(page)
  const printsKey = mapKeyboardCodeToEvdev(key)!
  const options = { textField: TextField.Never, printsKeymaps: true, printsKey }
  await installBinary(page, APP, await buildWaylandInteractiveGuestWasm(undefined, options))
  await submit(page, `${APP} >${LOG}`)
  const popup = page.locator('.wos-popup-layer .wayland-popup')
  await expect(popup).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(popup).toHaveCount(0)
}

/** All that the app printed, which is what reached it, in that order. */
async function printed(page: Page): Promise<string> {
  const owner = await current(page)
  return owner.evaluate(async (session, path) => {
    return (await session.runtime.filesystem.readText(path)) ?? ''
  }, LOG)
}

/** Presses and releases a key of a keyboard that has `character` on it. */
function typeCharacter(page: Page, character: string): Promise<void> {
  return page.evaluate(
    ([code, key]) => {
      for (const type of ['keydown', 'keyup']) {
        const event = new KeyboardEvent(type, { code, key, bubbles: true, cancelable: true })
        document.activeElement!.dispatchEvent(event)
      }
    },
    [KEY, character] as const,
  )
}

/** What each press of the key typed, for an app that uses the last keymap it got before it. */
function charactersTyped(log: string): (string | null)[] {
  const [, ...keymaps] = log.split(KEYMAP_START)
  const evdev = mapKeyboardCodeToEvdev(KEY)!
  return keymaps.flatMap((text) => {
    const presses = text.split(pressOf(KEY)).length - 1
    const character = new XkbReader(text).character(evdev, NO_MODIFIERS)
    return Array.from({ length: presses }, () => character)
  })
}

test('an app learns the layout of the keyboard before the first press that needs it', async ({
  page,
}) => {
  await openApp(page, KEY)
  await page.keyboard.press('x')
  await expect.poll(async () => charactersTyped(await printed(page))).toEqual(['x'])
  // Dvorak has `q` on that key.
  for (const character of ['q', 'q']) await typeCharacter(page, character)
  await expect.poll(async () => charactersTyped(await printed(page))).toEqual(['x', 'q', 'q'])
  expect((await printed(page)).split(KEYMAP_START)).toHaveLength(3)
})

test('an app gets the keys of the keypad', async ({ page }) => {
  await openApp(page, 'Numpad7')
  await page.keyboard.press('Numpad7')
  await expect.poll(() => printed(page)).toContain(pressOf('Numpad7'))
})
