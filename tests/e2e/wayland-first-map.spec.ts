import { expect, type Page } from '@playwright/test'
import { WorkerOutType, type WorkerOutMessage } from '../../src/compositor'
import { LayoutMode } from '../../src/wm'
import { command, installBinary, screen, submit } from './console'
import { FIRST_TERMINAL, openDesktop, loadDesktopModule, setLayout, windowFrame } from './desktop'
import { openWithoutTerminal, queueTerminals } from './early'
import { shellConsumer } from './prompt-consumer'
import { buildWaylandInteractiveGuestWasm, TextField } from './wayland-interactive'
import { ready, test } from './workspace'

const APP = '/tmp/first-map'
const KEY = 'x'
const PRINTED = 'KEY_EVDEV_45'

/** Hold the first picture and preserve the order of the compositor's subsequent messages. */
function holdFirstMap(types: typeof WorkerOutType) {
  const NativeWorker = window.Worker
  const pending: WorkerOutMessage[] = []
  let compositor: EventTarget | null = null
  let released = false
  let enabled = false
  function receive(event: MessageEvent<WorkerOutMessage>) {
    const { data, currentTarget } = event
    if (data?.type === types.SurfaceCommit && data.payload.pixels) compositor ??= currentTarget
    if (currentTarget !== compositor) return
    if (data.type === types.TextInputState && data.event.enabled) enabled = true
    if (released) return
    event.stopImmediatePropagation()
    pending.push(data)
  }
  window.Worker = class extends NativeWorker {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options)
      this.addEventListener('message', receive)
    }
  }
  return {
    held: () => pending.length > 0,
    enabled: () => enabled,
    release() {
      if (!compositor) throw new Error('No Wayland map pending')
      window.Worker = NativeWorker
      released = true
      for (const data of pending) compositor.dispatchEvent(new MessageEvent('message', { data }))
      pending.length = 0
    },
  }
}

test('a Wayland window first mapped after shell replacement leaves typing in the outside editor', async ({
  page,
}) => {
  await mapWhileEditing(page, false)
})

test('a Wayland window first mapped during a toolbar edit keeps typing in the mode editor', async ({
  page,
}) => {
  await mapWhileEditing(page, true)
})

async function editorAfterSwap(page: Page, inside: boolean) {
  if (inside) {
    await page.getByRole('button', { name: 'Mixed shell' }).click()
    const editor = page.getByLabel('Window note')
    await editor.click()
    return editor
  }
  await page.evaluate(() => {
    const editor = document.createElement('textarea')
    editor.setAttribute('aria-label', 'Host editor')
    document.body.append(editor)
    editor.focus()
  })
  const editor = page.getByLabel('Host editor')
  await page.getByRole('button', { name: 'Stock shell' }).click()
  return editor
}

async function mapWhileEditing(page: Page, inside: boolean) {
  await shellConsumer(page)
  const emulator = await openWithoutTerminal(page)
  const map = await page.evaluateHandle(holdFirstMap, WorkerOutType).finally(emulator.release)
  await ready(page)
  const desktop = await loadDesktopModule(page)
  await setLayout(page, desktop, LayoutMode.Tiling)
  const guest = await buildWaylandInteractiveGuestWasm(undefined, {
    textField: TextField.AfterPing,
  })
  await installBinary(page, APP, guest)
  await submit(page, APP)
  await expect.poll(() => map.evaluate((m) => m.held())).toBe(true)

  await page.getByRole('button', { name: 'Detach shell' }).click()
  await expect(page.getByRole('status')).toBeEmpty()
  const editor = await editorAfterSwap(page, inside)
  await expect(page.getByRole('status')).toContainText('Ready')
  await expect(editor).toBeFocused()

  await page.keyboard.type('before')
  const frame = page.locator('.wayland-window')
  await expect(frame).toHaveCount(0)
  await map.evaluate((m) => m.release())
  await expect(frame).toBeVisible()
  await expect.poll(() => map.evaluate((m) => m.enabled())).toBe(true)
  expect(await desktop.evaluate((d) => d.desktopSnapshot().focusedId)).toBe(
    await frame.getAttribute('data-window-id'),
  )
  await page.keyboard.type(KEY)
  await expect(editor).toBeFocused()
  await expect(editor).toHaveValue('before' + KEY)

  const title = frame.locator('.wos-win-title')
  const ime = page.getByLabel('Wayland text input')
  await title.click()
  await expect(ime).toBeFocused()
  await page.keyboard.insertText('guest')
  await page.keyboard.press(KEY)
  await expect.poll(() => screen(page)).toContain(`IME_COMMIT:guest\n${PRINTED}`)
  expect((await screen(page)).split('\n').filter((line) => line === PRINTED)).toEqual([PRINTED])
  await expect(editor).toHaveValue('before' + KEY)

  const terminal = windowFrame(page, FIRST_TERMINAL)
  await terminal.locator('.wos-win-title').click()
  await expect(terminal.locator('textarea')).toBeFocused()
  await editor.focus()
  await title.click()
  await expect(ime).toBeFocused()
}

for (const graphical of [false, true]) {
  test(`automatic fallback keeps typing outside the surviving ${graphical ? 'Wayland client' : 'terminal'}`, async ({
    page,
  }) => {
    await shellConsumer(page)
    const desktop = await openDesktop(page)
    if (graphical) await launchInteractive(page)
    const survivor = graphical ? page.locator('.wayland-window') : windowFrame(page, FIRST_TERMINAL)
    const id = await survivor.getAttribute('data-window-id')
    expect(id).toBeTruthy()
    const queue = await queueTerminals(page)
    await page.locator('.wos-top-new-term').click()
    await expect.poll(queue.asked).toBe(1)
    await page.getByRole('button', { name: 'Detach shell' }).click()
    await page.evaluate(() => {
      const field = document.createElement('textarea')
      field.setAttribute('aria-label', 'Outside editor')
      document.body.append(field)
      field.focus()
    })
    const editor = page.getByLabel('Outside editor')
    await page.getByRole('button', { name: 'Stock shell' }).click()
    await expect(editor).toBeFocused()
    await queue.refuse(0, 'No terminal')
    await expect.poll(() => desktop.evaluate((d) => d.desktopSnapshot().focusedId)).toBe(id)
    await page.keyboard.type(KEY)
    expect(await editor.inputValue()).toBe(KEY)
    await survivor.locator('.wos-win-title').click()
    if (!graphical) return command(page, 'echo intentional', 'intentional')
    await expect(page.getByLabel('Wayland text input')).toBeFocused()
    // A marker after explicit focus separates new input from any key leaked earlier.
    await page.keyboard.insertText('selected')
    await page.keyboard.press(KEY)
    await expect.poll(() => screen(page)).toContain(`IME_COMMIT:selected\n${PRINTED}`)
    expect((await screen(page)).split('\n').filter((line) => line === PRINTED)).toEqual([PRINTED])
  })
}

async function launchInteractive(page: Page) {
  const guest = await buildWaylandInteractiveGuestWasm(undefined, {
    textField: TextField.AfterPing,
  })
  await installBinary(page, APP, guest)
  await submit(page, APP)
  await expect(page.locator('.wayland-window')).toBeVisible()
  await expect(page.getByLabel('Wayland text input')).toBeFocused()
}
