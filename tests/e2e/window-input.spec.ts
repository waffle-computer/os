import { expect, type Locator, type Page } from '@playwright/test'
import { WlKeyboardKeyState, WorkerInType } from '../../src/compositor'
import { mapKeyboardCodeToEvdev } from '../../src/wm'
import { installBinary, screen, submit } from './console'
import { openDesktop } from './desktop'
import { buildWaylandInteractiveGuestWasm } from './wayland-interactive'
import { promptConsumer, switchPrompts } from './prompt-consumer'
import { test } from './workspace'

const APP = '/home/user/wl-input'
const KEY = 'x'
const PRINTED = 'KEY_EVDEV_45'

/** Count actual deliveries to the compositor worker, including clipboard requests with no reply. */
async function inputTrace(page: Page) {
  const types = [
    WorkerInType.KeyboardKey,
    WorkerInType.TextInputCommit,
    WorkerInType.SetHostSelection,
    WorkerInType.ReadSelection,
  ]
  return page.evaluateHandle((watched) => {
    const records: { type: string; key?: number; state?: number }[] = []
    const post = Worker.prototype.postMessage
    Worker.prototype.postMessage = new Proxy(post, {
      apply(send, worker, args) {
        const { type, key, state } = args[0] ?? {}
        if (watched.includes(type)) records.push({ type, key, state })
        return Reflect.apply(send, worker, args)
      },
    })
    return {
      records,
      restore: () => {
        Worker.prototype.postMessage = post
      },
    }
  }, types)
}

async function clipboardAt(field: Locator) {
  await field.evaluate((element) => {
    const data = new DataTransfer()
    data.setData('text/plain', 'Field selection')
    for (const type of ['copy', 'paste']) {
      const event = new Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'clipboardData', { value: data })
      element.dispatchEvent(event)
    }
  })
}

async function editOutside(page: Page) {
  await page.evaluate(() => {
    const field = document.createElement('input')
    field.setAttribute('aria-label', 'Other application')
    Object.assign(field.style, { position: 'fixed', top: '0', left: '0', zIndex: '9999' })
    document.body.append(field)
  })
  const field = page.getByLabel('Other application')
  await field.click()
  await page.keyboard.type(KEY)
  await page.keyboard.press('Alt+Shift+Enter')
  await expect(field).toBeFocused()
  await expect(field).toHaveValue(KEY)
  await clipboardAt(field)
}

async function cancelPower(page: Page, activation: string, custom: boolean) {
  await page.getByRole('button', { name: 'Waffle OS', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Power off' }).click()
  const dialog = page.getByRole('alertdialog')
  const cancel = dialog.getByRole('button', { name: 'Cancel' })
  if (custom) {
    const field = dialog.getByLabel('Private note')
    await field.press(KEY)
    await expect(field).toHaveValue(KEY)
    await clipboardAt(field)
  }
  await cancel.focus()
  await page.keyboard.press(KEY)
  await clipboardAt(cancel)
  await page.keyboard.press(activation)
  await expect(dialog).toBeHidden()
}

test('a selected Wayland app releases a held key but leaves host typing and clipboard alone', async ({
  page,
}) => {
  await promptConsumer(page)
  const desktop = await openDesktop(page)
  await installBinary(page, APP, await buildWaylandInteractiveGuestWasm())
  await submit(page, APP)
  const popup = page.locator('.wayland-popup')
  await expect(popup).toBeVisible()
  // Mapping can precede the grab. This guest sends the grab on keyboard enter, then enables text.
  await expect.poll(() => desktop.evaluate((d) => d.desktopSnapshot().imeEnabled)).toBe(true)
  await page.keyboard.press('Escape')
  await expect(popup).toBeHidden()
  const ime = page.getByLabel('Wayland text input')
  await expect(ime).toBeFocused()
  const selected = () => desktop.evaluate((d) => d.desktopSnapshot().focusedId)
  const id = await selected()
  const frame = page.locator('.wayland-window')
  const fill = frame.getByRole('button', { name: /^(Maximize|Restore)/ })
  const trace = await inputTrace(page)
  try {
    await page.keyboard.down(KEY)
    await expect.poll(() => screen(page)).toContain(PRINTED)
    await fill.focus()
    await page.keyboard.up(KEY)
    await expect(fill).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(fill).toHaveAttribute('aria-pressed', 'true')
    await fill.focus()
    await page.keyboard.press('Space')
    await expect(fill).toHaveAttribute('aria-pressed', 'false')
    await cancelPower(page, 'Enter', false)
    expect(await selected()).toBe(id)
    await switchPrompts(page, 'Custom')
    await cancelPower(page, 'Space', true)
    expect(await selected()).toBe(id)
    await switchPrompts(page, 'Stock')
    await cancelPower(page, 'Space', false)
    await editOutside(page)
    expect(await selected()).toBe(id)
    // A late input from the offstage IME cannot type over another field.
    await ime.evaluate((el) => el.dispatchEvent(new InputEvent('input', { data: 'stale' })))
    await ime.focus()
    await page.keyboard.press(KEY)
    await expect.poll(async () => (await screen(page)).split(PRINTED).length - 1).toBe(2)
    const pair = [WlKeyboardKeyState.Pressed, WlKeyboardKeyState.Released].map((state) => ({
      type: WorkerInType.KeyboardKey,
      key: mapKeyboardCodeToEvdev('KeyX'),
      state,
    }))
    expect(await trace.evaluate(({ records }) => records)).toEqual(pair.concat(pair))
  } finally {
    await trace.evaluate(({ restore }) => restore())
  }
})
