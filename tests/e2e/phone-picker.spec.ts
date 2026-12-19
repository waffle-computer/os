import { expect, type Page } from '@playwright/test'
import { command, screen, submit } from './console'
import { FIRST_TERMINAL, openDesktop, windowFrame } from './desktop'
import {
  cancelTouch,
  card,
  centre,
  drag,
  expectCentred,
  expectFront,
  expectNear,
  FLICK,
  glass,
  handle,
  liftTouch,
  openOverview,
  openTerminals,
  PHONE,
  restingBox,
  SLOW,
  snapshot,
  swipeHandle,
  visiblePart,
  WIDTH,
} from './phone'
import { current, test } from './workspace'

test.use(PHONE)

const NEW_TERMINAL = 'new-terminal'

/** The overview's buttons in document order, which is the order focus moves in. */
const focusOrder = (page: Page) =>
  glass(page)
    .locator('button')
    .evaluateAll(
      (buttons, plus) => buttons.map((el) => (el as HTMLElement).dataset.cardId ?? plus),
      NEW_TERMINAL,
    )

/** The same buttons from left to right on screen. */
async function screenOrder(page: Page): Promise<string[]> {
  const ids = await focusOrder(page)
  const places = await Promise.all(
    ids.map(async (id) => ({ id, x: (await centre(button(page, id))).x })),
  )
  return places.toSorted((a, b) => a.x - b.x).map(({ id }) => id)
}

const button = (page: Page, id: string) =>
  id === NEW_TERMINAL ? glass(page).locator('[data-action="new-terminal"]') : card(page, id)

/** Opens the picker and waits for it to rest on the card of `id`. */
async function openOn(page: Page, id: string): Promise<void> {
  await openOverview(page)
  await expect(card(page, id)).toBeFocused()
  await expectCentred(card(page, id))
}

/** Pans the picker to card `id` and opens it. */
async function pick(page: Page, id: string): Promise<void> {
  await card(page, id).focus()
  await expectCentred(card(page, id))
  await page.keyboard.press('Enter')
  await expectFront(page, id)
}

/**
 * Taps card `id` until the picker closes. This spec keeps Firefox's own limit on how long a tap may
 * take (`SLOW_TAPS` lifts it elsewhere): a busy machine may hold one tap past it, so the finger
 * tries again, but a handler of ours that held every tap too long would fail here.
 */
async function tapOpen(page: Page, id: string): Promise<void> {
  const at = await visiblePart(card(page, id))
  await expect(async () => {
    await page.touchscreen.tap(at.x, at.y)
    await expect(glass(page)).toBeHidden({ timeout: 2_000 })
  }).toPass({ timeout: 20_000 })
}

/** Flicks card `id` up and waits for its window to close. */
async function flickAway(page: Page, id: string): Promise<void> {
  const from = await visiblePart(card(page, id))
  const to = { x: from.x, y: from.y - 320 }
  await drag(page, `.wos-overview [data-card-id="${id}"]`, from, { ...FLICK, to })
  await expect(card(page, id)).toHaveCount(0)
}

test('cards keep their place, and the picker opens on the app in front', async ({ page }) => {
  await openDesktop(page)
  await openTerminals(page, 3)
  const order = [FIRST_TERMINAL, 'terminal-2', 'terminal-3', NEW_TERMINAL]
  await openOn(page, 'terminal-3')
  expect(await focusOrder(page)).toEqual(order)
  expect(await screenOrder(page)).toEqual(order)
  await pick(page, FIRST_TERMINAL)

  await openOn(page, FIRST_TERMINAL)
  expect(await focusOrder(page)).toEqual(order)
  expect(await screenOrder(page)).toEqual(order)
  // A finger opens the card it taps, off the middle too.
  await tapOpen(page, 'terminal-2')
  await expectFront(page, 'terminal-2')

  // A new window joins at the right end, whichever app it opened from.
  await page.keyboard.press('Alt+Shift+Enter')
  await expectFront(page, 'terminal-4')
  await openOn(page, 'terminal-4')
  const longer = [FIRST_TERMINAL, 'terminal-2', 'terminal-3', 'terminal-4', NEW_TERMINAL]
  expect(await focusOrder(page)).toEqual(longer)
  expect(await screenOrder(page)).toEqual(longer)
})

test('focus moves through the cards from left to right', async ({ page }) => {
  await openDesktop(page)
  await openTerminals(page, 3)
  await openOn(page, 'terminal-3')
  await pick(page, 'terminal-2')
  await openOn(page, 'terminal-2')
  for (const [key, id] of [
    ['Tab', 'terminal-3'],
    ['Tab', NEW_TERMINAL],
    ['Shift+Tab', 'terminal-3'],
    ['Shift+Tab', 'terminal-2'],
    ['Shift+Tab', FIRST_TERMINAL],
  ] as const) {
    await page.keyboard.press(key)
    await expect(button(page, id)).toBeFocused()
    await expectCentred(button(page, id))
  }
})

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`the handle goes one app either way and stops at the ends (motion: ${reducedMotion})`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion })
    await openDesktop(page)
    // With one window there is nowhere to go.
    await swipeHandle(page, 240, 0)
    await expectFront(page, FIRST_TERMINAL)
    await swipeHandle(page, -240, 0)
    await expectFront(page, FIRST_TERMINAL)

    await openTerminals(page, 3)
    await swipeHandle(page, 240, 0)
    await expectFront(page, 'terminal-2')
    await swipeHandle(page, 240, 0)
    await expectFront(page, FIRST_TERMINAL)
    await swipeHandle(page, 240, 0)
    await expectFront(page, FIRST_TERMINAL)
    await swipeHandle(page, -240, 0)
    await expectFront(page, 'terminal-2')
    await swipeHandle(page, -240, 0)
    await expectFront(page, 'terminal-3')
    await swipeHandle(page, -240, 0)
    await expectFront(page, 'terminal-3')
  })
}

test('the app beside it follows the finger live, and a cancelled swipe changes nothing', async ({
  page,
}) => {
  await openDesktop(page)
  await openTerminals(page, 3)
  await swipeHandle(page, 240, 0)
  await expectFront(page, 'terminal-2')
  const x = async (id: string) => (await windowFrame(page, id).boundingBox())!.x
  const sides = [
    { dx: 150, beside: FIRST_TERMINAL, away: 'terminal-3' },
    { dx: -150, beside: 'terminal-3', away: FIRST_TERMINAL },
  ]
  for (const { dx, beside, away } of sides) {
    const from = await centre(handle(page))
    const to = { x: from.x + dx, y: from.y }
    await drag(page, '.wos-home-handle', from, { ...SLOW, to, stayDown: true })
    await expect(windowFrame(page, beside)).toBeVisible()
    await expect(windowFrame(page, away)).toBeHidden()
    expectNear(await x('terminal-2'), dx)
    expect(Math.sign((await x(beside)) - dx)).toBe(-Math.sign(dx))
    expect(Math.abs((await x(beside)) - dx)).toBeGreaterThan(WIDTH)
    await cancelTouch(page, to)
    await expectFront(page, 'terminal-2')
    await expect(windowFrame(page, beside)).toBeHidden()
  }
  // It is the app that shows, not a picture of it: typing still reaches it.
  await command(page, 'echo STILL_HERE', 'STILL_HERE')
})

test('a closed card gives its place to the next one, or the one before it at the end', async ({
  page,
}) => {
  await openDesktop(page)
  await openTerminals(page, 5)
  await openOn(page, 'terminal-5')
  await pick(page, 'terminal-2')
  await openOn(page, 'terminal-2')
  // The app in front, in the middle of the strip…
  await flickAway(page, 'terminal-2')
  await expectCentred(card(page, 'terminal-3'))
  // …a card beside the centred one, which stays…
  await flickAway(page, FIRST_TERMINAL)
  await expectCentred(card(page, 'terminal-3'))
  // …and the last one.
  await card(page, 'terminal-5').focus()
  await expectCentred(card(page, 'terminal-5'))
  await flickAway(page, 'terminal-5')
  await expectCentred(card(page, 'terminal-4'))
  expect(await focusOrder(page)).toEqual(['terminal-3', 'terminal-4', NEW_TERMINAL])
})

/** Let Bash exit under the finger without moving focus or waiting for sleep to install. */
async function openWaitingShell(page: Page, number: number) {
  // Finish opening the preceding terminal before capturing the next one's input.
  await openTerminals(page, number - 1)
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
  const session = await current(page)
  const release = await session.evaluateHandle((s) => {
    const open = s.openExtraTerminal.bind(s)
    let port: Awaited<ReturnType<typeof open>>
    s.openExtraTerminal = async (...args) => {
      s.openExtraTerminal = open
      port = await open(...args)
      return port
    }
    return () => {
      if (!port) throw new Error('Missing terminal for the waiting shell')
      return port.io.send(new TextEncoder().encode('go\n'))
    }
  })
  await openTerminals(page, number, number)
  await submit(page, 'read -r -p waiting && [ "$REPLY" = go ] && exit')
  await expect.poll(() => screen(page)).toMatch(/\nwaiting$/)
  return () => release.evaluate((send) => send())
}

test('a strip pulled past the first card stays on it while another app exits', async ({ page }) => {
  await openDesktop(page)
  const exit = await openWaitingShell(page, 2)
  await openTerminals(page, 4, 3)
  await openOverview(page)
  await card(page, FIRST_TERMINAL).focus()
  await expectCentred(card(page, FIRST_TERMINAL))
  const y = (await centre(glass(page))).y
  const to = { x: 380, y }
  await drag(page, '.wos-overview', { x: 25, y }, { ...SLOW, to, stayDown: true })
  const pulled = (await centre(card(page, FIRST_TERMINAL))).x
  expect(pulled).toBeGreaterThan(WIDTH / 2)
  await exit()
  await expect(card(page, 'terminal-2')).toHaveCount(0)
  expectNear((await centre(card(page, FIRST_TERMINAL))).x, pulled)
  await liftTouch(page, to)
  await expectCentred(card(page, FIRST_TERMINAL))
})

test('a swipe counts the travel that arrives only with the release', async ({ page }) => {
  await openDesktop(page)
  await openTerminals(page, 3)
  await swipeHandle(page, 240, 0)
  await expectFront(page, 'terminal-2')
  const from = await centre(handle(page))
  const swipe = (moved: number, lifted: number) =>
    drag(page, '.wos-home-handle', from, {
      ...SLOW,
      to: { x: from.x + moved, y: from.y },
      liftAt: { x: from.x + lifted, y: from.y },
    })
  await swipe(150, 260)
  await expectFront(page, FIRST_TERMINAL)
  await swipe(-150, -260)
  await expectFront(page, 'terminal-2')
  // Back where it came from, it goes nowhere.
  await swipe(-260, -60)
  await expectFront(page, 'terminal-2')
})

test('a throw caught on its way drops what it carried when its app exits', async ({ page }) => {
  await openDesktop(page)
  const exit = await openWaitingShell(page, 3)
  await swipeHandle(page, 240, 0)
  await expectFront(page, 'terminal-2')
  const { y } = await centre(handle(page))
  const at = { x: 195, y }
  const plan = { ...FLICK, steps: 6, to: { x: 155, y }, catchAt: at }
  await drag(page, '.wos-home-handle', { x: 235, y }, plan)
  expect((await windowFrame(page, 'terminal-2').boundingBox())!.x).toBeLessThan(0)
  await exit()
  await expect(windowFrame(page, 'terminal-3')).toHaveCount(0)
  // The app in front fills the screen under the finger that holds it.
  await expect.poll(async () => (await windowFrame(page, 'terminal-2').boundingBox())!.x).toBe(0)
  await liftTouch(page, at)
  await expectFront(page, 'terminal-2')
})

test('a window that opens in front while the handle is held takes it when it lifts', async ({
  page,
}) => {
  await openDesktop(page)
  await openTerminals(page, 3)
  await swipeHandle(page, 240, 0)
  await expectFront(page, 'terminal-2')
  await swipeHandle(page, 240, 0)
  await expectFront(page, FIRST_TERMINAL)
  const { y } = await centre(handle(page))
  const to = { x: 320, y }
  await drag(page, '.wos-home-handle', { x: 60, y }, { ...SLOW, to, stayDown: true })
  await page.keyboard.press('Alt+Shift+Enter')
  await expect.poll(async () => (await snapshot(page)).focusedId).toBe('terminal-4')
  // The engine publishes a frame per animation frame: the phone has drawn it after two.
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  )
  await liftTouch(page, to)
  await expectFront(page, 'terminal-4')
  // Its neighbour stays out of sight: the strip went nowhere.
  await expect(windowFrame(page, 'terminal-3')).toBeHidden()
})

test('Escape that abandons a mouse pan keeps the picker open when the button lifts', async ({
  page,
}) => {
  await openDesktop(page)
  await openTerminals(page, 3)
  await openOn(page, 'terminal-3')
  const from = await centre(glass(page))
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(from.x + 80, from.y, { steps: 4 })
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expectCentred(card(page, 'terminal-3'))
  expect((await snapshot(page)).overviewOpen).toBe(true)
  // The next click is one of its own.
  const at = await visiblePart(card(page, 'terminal-2'))
  await page.mouse.click(at.x, at.y)
  await expectFront(page, 'terminal-2')
})

test('a mouse click opens the card under it, wherever the card is', async ({ page }) => {
  await openDesktop(page)
  await openTerminals(page, 3)
  await openOverview(page)
  const at = await visiblePart(card(page, 'terminal-2'))
  await page.mouse.click(at.x, at.y)
  await expect(glass(page)).toBeHidden()
  await expect.poll(async () => (await snapshot(page)).focusedId).toBe('terminal-2')
})

test('focus that moves to a card off the screen mid-drag never scrolls the strip', async ({
  page,
}) => {
  await openDesktop(page)
  await openTerminals(page, 3)
  await openOverview(page)
  await card(page, FIRST_TERMINAL).focus()
  await expectCentred(card(page, FIRST_TERMINAL))
  const from = await centre(glass(page))
  const to = { x: from.x - 20, y: from.y }
  await drag(page, '.wos-overview', from, { ...SLOW, to, stayDown: true })
  await glass(page).locator('[data-action="new-terminal"]').focus()
  const layer = page.locator('.wos-wm')
  const scroll = () => layer.evaluate((el) => ({ left: el.scrollLeft, top: el.scrollTop }))
  expect(await scroll()).toEqual({ left: 0, top: 0 })
  await layer.evaluate((el) => el.scrollTo({ left: 300, top: 300 }))
  expect(await scroll()).toEqual({ left: 0, top: 0 })
  await liftTouch(page, to)
  await expectCentred(card(page, FIRST_TERMINAL))
})

test('focus never follows a card that was flicked away', async ({ page }) => {
  await openDesktop(page)
  await openTerminals(page, 4)
  await openOverview(page)
  await card(page, 'terminal-2').focus()
  await expectCentred(card(page, 'terminal-2'))
  const flicked = card(page, 'terminal-3')
  const from = await visiblePart(flicked)
  const to = { x: from.x, y: from.y - 300 }
  const selector = '.wos-overview [data-card-id="terminal-3"]'
  await drag(page, selector, from, { ...SLOW, to, stayDown: true })
  // Focus moves to the card as it starts to fly off.
  await liftTouch(page, to, selector)
  await expect(flicked).toHaveCount(0)
  await expectCentred(card(page, 'terminal-2'))
  await restingBox(card(page, 'terminal-2'))
  await expectCentred(card(page, 'terminal-2'))
})
