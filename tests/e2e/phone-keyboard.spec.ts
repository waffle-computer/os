import { expect, type Page } from '@playwright/test'
import { installBinary, submit } from './console'
import { FIRST_TERMINAL, openDesktop, windowFrame } from './desktop'
import { card, glass, keys, openTerminals, PHONE, snapshot, swipeHandle } from './phone'
import { SLOW_TAPS } from './touch'
import { emulateVisualViewport } from './viewport'
import { buildWaylandShmGuestWasm } from './wayland-client'
import { buildWaylandInteractiveGuestWasm, TextField } from './wayland-interactive'
import { screen, test } from './workspace'

test.use(PHONE)
test.use(SLOW_TAPS)

const FULL = PHONE.viewport.height
/** What is left of the screen above the keyboard. */
const FITTED = 500
const INPUT = '.ghostty-webgpu-input'
const terminalInput = (page: Page, id: string) => windowFrame(page, id).locator(INPUT)
const mainHeight = (page: Page) =>
  page.locator('main').evaluate((main: HTMLElement) => main.offsetHeight)

async function openKeyboard(page: Page): Promise<void> {
  await emulateVisualViewport(page, FITTED, 0, 1)
  await expect.poll(() => mainHeight(page)).toBe(FITTED)
}

/** Opens the overview from the pill and samples `<main>`, a window and its card in each frame. */
function heightsWhileOpening(page: Page, frames: number) {
  return page.evaluate(
    async ({ frames, id }) => {
      const main = document.querySelector('main')!
      const front = document.querySelector<HTMLElement>(`.wos-overview [data-card-id="${id}"]`)!
      const app = document.querySelector<HTMLElement>(`[data-window-id="${id}"] .wos-win-body`)!
      document.querySelector<HTMLElement>('.wos-top-bar [data-action="overview"]')!.click()
      const samples: { main: number; app: number; card: number }[] = []
      for (let frame = 0; frame < frames; frame++) {
        await new Promise(requestAnimationFrame)
        samples.push({
          main: main.offsetHeight,
          app: app.offsetHeight,
          card: front.offsetHeight,
        })
      }
      return samples
    },
    { frames, id: FIRST_TERMINAL },
  )
}

/**
 * Records every size each terminal is laid out at from now on, and every height `<main>` is given,
 * one taken back before the page is drawn included: a Wayland client is told of those at once.
 */
function watchSizes(page: Page) {
  return page.evaluateHandle(() => {
    const main = document.querySelector('main')!
    const terminals: Record<string, string[]> = {}
    const fits = new Set([main.style.cssText])
    const observer = new ResizeObserver((entries) => {
      for (const { target, contentRect } of entries) {
        const id = (target as HTMLElement).dataset.terminalId!
        const size = `${contentRect.width}x${contentRect.height}`
        terminals[id] = (terminals[id] ?? []).concat(size)
      }
    })
    for (const el of document.querySelectorAll('.wos-terminal-mount')) observer.observe(el)
    new MutationObserver((changes) => {
      for (const { oldValue } of changes) fits.add(oldValue ?? '')
      fits.add(main.style.cssText)
    }).observe(main, { attributeFilter: ['style'], attributeOldValue: true })
    return { sizes: () => ({ terminals, fits: Array.from(fits) }) }
  })
}

/** Lets a resize that is under way reach the terminals. */
function drawn(page: Page, frames = 3): Promise<void> {
  return page.evaluate(async (frames) => {
    for (let frame = 0; frame < frames; frame++) await new Promise(requestAnimationFrame)
  }, frames)
}

test('the overview opens at full height while the closing keyboard still covers the viewport', async ({
  page,
}) => {
  await openDesktop(page)
  const frame = windowFrame(page, FIRST_TERMINAL)
  const { y } = (await frame.boundingBox())!
  const app = await frame.locator('.wos-win-body').evaluate((el: HTMLElement) => el.offsetHeight)
  await openKeyboard(page)

  const samples = await heightsWhileOpening(page, 5)
  // The card shows the touch keys too, down to the bottom of the screen.
  const full = { main: FULL, app, card: FULL - y }
  expect(samples).toEqual(samples.map(() => full))
  await expect(glass(page)).toBeVisible()

  // The old height, reported again after the keyboard closed, changes nothing.
  await emulateVisualViewport(page, FITTED, 0, 1)
  await emulateVisualViewport(page, FITTED, 40, 1)
  expect(await page.locator('main').boundingBox()).toMatchObject({ y: 0, height: FULL })

  // Back in the terminal its keyboard is open again, and the app fits above it.
  await emulateVisualViewport(page, FITTED, 0, 1)
  await card(page, FIRST_TERMINAL).tap()
  await expect(terminalInput(page, FIRST_TERMINAL)).toBeFocused()
  await expect.poll(() => mainHeight(page)).toBe(FITTED)
  await emulateVisualViewport(page, FULL, 0, 1)
  expect(await mainHeight(page)).toBe(FULL)
})

test('focus that moves between text fields, or leaves and returns, resizes no terminal', async ({
  page,
}) => {
  await openDesktop(page)
  await openTerminals(page, 2)
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/~ \$$/)
  await openKeyboard(page)
  const second = terminalInput(page, 'terminal-2')
  await expect(second).toBeFocused()
  await drawn(page)
  const watch = await watchSizes(page)
  const sizes = () => watch.evaluate((watched) => watched.sizes())
  await drawn(page)
  const before = await sizes()
  expect(Object.keys(before.terminals).toSorted()).toEqual([FIRST_TERMINAL, 'terminal-2'])
  const expectUntouched = async () => {
    await drawn(page)
    expect(await mainHeight(page)).toBe(FITTED)
    expect(await sizes()).toEqual(before)
  }

  await keys(page).getByRole('button', { name: 'Ctrl-C', exact: true }).tap()
  await expectUntouched()

  // A press takes focus from the field, and the click that follows gives it back.
  await second.evaluate(async (input: HTMLElement) => {
    input.blur()
    await Promise.resolve()
    input.focus()
  })
  await expectUntouched()

  await swipeHandle(page, 240, 0)
  await expect(terminalInput(page, FIRST_TERMINAL)).toBeFocused()
  await expectUntouched()

  await page.locator('.wos-top-console').tap()
  await expect(page.locator('#console').locator(INPUT)).toBeFocused()
  await expectUntouched()
})

/**
 * Starts a Wayland app from a terminal with the keyboard open, waits for it to settle in the state
 * `settled` describes, and returns the sizes everything behind it went through.
 */
async function startApp(page: Page, guest: Uint8Array, settled: () => Promise<unknown>) {
  await openDesktop(page)
  await installBinary(page, '/home/user/app', guest)
  await openKeyboard(page)
  await drawn(page)
  const watch = await watchSizes(page)
  await drawn(page)
  await submit(page, './app')
  await expect(page.locator('.wayland-window')).toBeVisible()
  await settled()
  await expect(keys(page)).toBeHidden()
  await drawn(page, 10)
  const { terminals, fits } = await watch.evaluate((watched) => watched.sizes())
  return { terminal: terminals[FIRST_TERMINAL]!, fits }
}

const noTextField = async (page: Page) => {
  await expect.poll(() => mainHeight(page)).toBe(FULL)
  expect((await snapshot(page)).imeEnabled).toBe(false)
}

const WITH_TEXT_FIELD = {
  'with a text field': TextField.AtOnce,
  'that answers a ping before its text field has the focus': TextField.AfterPing,
}

for (const [name, textField] of Object.entries(WITH_TEXT_FIELD)) {
  test(`an app ${name} starts above the open keyboard and is resized once`, async ({ page }) => {
    const guest = await buildWaylandInteractiveGuestWasm(undefined, { textField })
    const { terminal, fits } = await startApp(page, guest, () =>
      expect.poll(async () => (await snapshot(page)).imeEnabled).toBe(true),
    )
    expect(await mainHeight(page)).toBe(FITTED)
    expect(fits).toHaveLength(1)
    // The touch keys make way for the app.
    expect(terminal).toHaveLength(2)
  })
}

const WITHOUT_TEXT_FIELD = {
  'never takes text': () => buildWaylandShmGuestWasm(),
  'has no text field in use': () =>
    buildWaylandInteractiveGuestWasm(undefined, { textField: TextField.Never }),
}

for (const [name, build] of Object.entries(WITHOUT_TEXT_FIELD)) {
  test(`an app that ${name} starts at full height and is resized once`, async ({ page }) => {
    const { terminal } = await startApp(page, await build(), () => noTextField(page))
    expect(terminal).toHaveLength(2)
  })
}
