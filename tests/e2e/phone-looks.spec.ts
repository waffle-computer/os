import { expect, type Page } from '@playwright/test'
import { CardLook, type CardLookValue } from '../../src/wm'
import { LauncherItem } from '../../src/ui/shell/launcher'
import { FIRST_TERMINAL, openDesktop, windowFrame } from './desktop'
import {
  appPill,
  cancelTouch,
  card,
  cardOrder,
  centre,
  drag,
  expectCentred,
  expectFront,
  FLICK,
  glass,
  handle,
  heldWindow,
  keys,
  liftTouch,
  moveTouch,
  openOn,
  openOverview,
  openTerminals,
  PHONE,
  pickUpCard,
  restingBox,
  SLOW,
  snapshot,
  swipeHandle,
  terminals,
  visiblePart,
  WIDTH,
} from './phone'
import { SLOW_TAPS } from './touch'
import { screen, test } from './workspace'

test.use(PHONE)
test.use(SLOW_TAPS)

const launcherButton = (page: Page) => page.locator('.wos-top-launcher')
const lookItems = (page: Page) =>
  page.locator(`.wos-launcher [data-item="${LauncherItem.CardLook}"]`)
const lookItem = (page: Page, look: CardLookValue) =>
  page.locator(`.wos-launcher [data-card-look="${look}"]`)
const newTerminal = (page: Page) => glass(page).locator('[data-action="new-terminal"]')

async function chooseLook(page: Page, look: CardLookValue): Promise<void> {
  await launcherButton(page).tap()
  await lookItem(page, look).tap()
  await expect(page.locator('.wos-launcher')).toBeHidden()
}

/** The cards from left to right on screen. */
async function screenOrder(page: Page): Promise<string[]> {
  const ids = await cardOrder(page)
  const left = await Promise.all(
    ids.map(async (id) => ({ id, x: (await restingBox(card(page, id))).x })),
  )
  return left.toSorted((a, b) => a.x - b.x).map(({ id }) => id)
}

async function tapAt(page: Page, at: { x: number; y: number }): Promise<void> {
  await page.touchscreen.tap(at.x, at.y)
}

for (const look of Object.values(CardLook)) {
  test(`the ${look} picker taps, flicks, holds and swipes with eight windows`, async ({ page }) => {
    await openDesktop(page)
    await openTerminals(page, 8)
    await openOverview(page)
    await chooseLook(page, look)
    expect(await screenOrder(page)).toEqual(terminals(8))
    await expectCentred(card(page, 'terminal-8'))

    // What peeks in on either side opens, and the middle card does.
    await card(page, 'terminal-4').focus()
    await expectCentred(card(page, 'terminal-4'))
    await tapAt(page, await visiblePart(card(page, 'terminal-3')))
    await expectFront(page, 'terminal-3')
    await openOn(page, 'terminal-4')
    await tapAt(page, await visiblePart(card(page, 'terminal-5')))
    await expectFront(page, 'terminal-5')
    await openOn(page, 'terminal-5')
    await tapAt(page, await visiblePart(card(page, 'terminal-5')))
    await expectFront(page, 'terminal-5')

    // The handle goes along the strip as the cards stand.
    await swipeHandle(page, 240, 0)
    await expectFront(page, 'terminal-4')

    // A held card changes places with its neighbour, whose place is not at the screen's edge.
    await openOn(page, 'terminal-4')
    const from = await visiblePart(card(page, 'terminal-4'))
    await pickUpCard(page, 'terminal-4', from)
    await restingBox(card(page, 'terminal-4'))
    const to = { x: from.x - 130, y: from.y }
    await moveTouch(page, from, to)
    await liftTouch(page, to)
    const moved = [1, 2, 4, 3, 5, 6, 7, 8].map((n) => `terminal-${n}`)
    await expect.poll(() => cardOrder(page)).toEqual(moved)
    await expect(heldWindow(page)).toHaveCount(0)
    await expectCentred(card(page, 'terminal-4'))
    expect(await screenOrder(page)).toEqual(moved)

    // A flick closes the card under the finger, in the middle or beside it.
    for (const id of ['terminal-4', 'terminal-5']) {
      const at = await visiblePart(card(page, id))
      const up = { ...FLICK, to: { x: at.x, y: at.y - 320 } }
      await drag(page, `.wos-overview [data-card-id="${id}"]`, at, up)
      await expect(card(page, id)).toHaveCount(0)
    }
    await expectCentred(card(page, 'terminal-3'))
  })

  test(`the ${look} picker with one window, then two`, async ({ page }) => {
    await openDesktop(page)
    await chooseLook(page, look)
    await appPill(page).tap()
    await expectCentred(card(page, FIRST_TERMINAL))
    await tapAt(page, await visiblePart(newTerminal(page)))
    await expect(glass(page)).toBeHidden()
    await expect.poll(async () => (await snapshot(page)).windowIds.length).toBe(2)
    await expectFront(page, 'terminal-2')

    // A short drag up, more up than sideways, is enough for cards this tall.
    await swipeHandle(page, 20, -110)
    await expect(glass(page)).toBeVisible()
    await expectCentred(card(page, 'terminal-2'))
    expect(await screenOrder(page)).toEqual(terminals(2))
    await tapAt(page, await visiblePart(card(page, FIRST_TERMINAL)))
    await expectFront(page, FIRST_TERMINAL)
    await swipeHandle(page, -240, 0)
    await expectFront(page, 'terminal-2')
  })
}

test('the menu changes the look of the open picker, and it stays for later visits', async ({
  page,
}) => {
  await openDesktop(page)
  await openTerminals(page, 3)
  await openOverview(page)
  const left = async () => (await restingBox(card(page, 'terminal-2'))).x
  const stacked = await left()
  await launcherButton(page).tap()
  await expect(lookItems(page)).toHaveText(['Stacked', 'Side by side', 'Overlapping'])
  await expect(lookItem(page, CardLook.Stacked)).toHaveAttribute('aria-checked', 'true')
  // Window layouts mean nothing on a phone.
  await expect(page.locator(`[data-item="${LauncherItem.Layout}"]`).first()).toBeHidden()
  await lookItem(page, CardLook.SideBySide).tap()
  await expect.poll(async () => (await snapshot(page)).overviewOpen).toBe(true)
  await expect.poll(left).toBeLessThan(stacked - 100)

  await openDesktop(page)
  await openTerminals(page, 2)
  await launcherButton(page).tap()
  await expect(lookItem(page, CardLook.SideBySide)).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Escape')
  await openOverview(page)
  expect((await restingBox(card(page, FIRST_TERMINAL))).x).toBeLessThan(stacked - 100)
})

test('a card has the touch keys under its terminal, where they are in the app', async ({
  page,
}) => {
  await openDesktop(page)
  const frame = windowFrame(page, FIRST_TERMINAL)
  const real = keys(page).getByRole('button', { name: 'Tab', exact: true })
  const before = (await real.boundingBox())!
  const body = (await frame.locator('.wos-win-body').boundingBox())!
  // Up until the app is a card, and back to where that card is all but the app's size.
  const at = await centre(handle(page))
  const up = { x: at.x, y: at.y - 60 }
  const to = { x: at.x, y: at.y - 1 }
  await drag(page, '.wos-home-handle', at, { ...SLOW, to: up, stayDown: true })
  await expect(keys(page)).toBeHidden()
  await moveTouch(page, up, to)
  const picture = frame.locator('.wos-card-under button', { hasText: /^Tab$/ })
  const drawn = (await picture.boundingBox())!
  for (const side of ['x', 'y', 'width', 'height'] as const) {
    expect(Math.abs(drawn[side] - before[side])).toBeLessThan(2)
  }
  await cancelTouch(page, to)
  await expect(keys(page)).toBeVisible()
  await expect(picture).toBeHidden()

  await openOverview(page)
  const box = await restingBox(card(page, FIRST_TERMINAL))
  // The window was not resized: it is drawn smaller, above its keys.
  const scale = box.width / WIDTH
  const small = (await frame.locator('.wos-win-body').boundingBox())!
  expect(small.height / scale).toBeCloseTo(body.height, 0)
  const row = (await frame.locator('.wos-card-under .touch-keys').boundingBox())!
  expect(row.y).toBeGreaterThanOrEqual(small.y + small.height)
  expect(row.y + row.height).toBeCloseTo(box.y + box.height, 0)
})

test('the touch keys type into a console opened over the picker', async ({ page }) => {
  await openDesktop(page)
  await openOverview(page)
  await restingBox(card(page, FIRST_TERMINAL))
  const panel = page.locator('#console')
  await expect(keys(page)).toBeHidden()
  await page.locator('.wos-top-console').tap()
  await expect(panel).toBeVisible()
  await expect(keys(page)).toBeVisible()
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
  // A tap on the row, where the picker's cards reach down to as well.
  await keys(page).getByRole('button', { name: 'Ctrl-C', exact: true }).tap()
  await expect.poll(() => screen(page)).toMatch(/\^C\s+.*~ \$$/)
  await expect(panel).toBeVisible()

  await page.locator('.wos-top-console').tap()
  await expect(panel).toBeHidden()
  await expect(keys(page)).toBeHidden()
  await expect(glass(page)).toBeVisible()
})

test('a card’s name stands over its middle, or after its icon in a stack', async ({ page }) => {
  await openDesktop(page)
  await openOverview(page)
  const name = glass(page).locator('.wos-card-name')
  const beside = async () => {
    const over = await restingBox(card(page, FIRST_TERMINAL))
    const box = await restingBox(name)
    return { left: box.x - over.x, right: over.x + over.width - box.x - box.width }
  }
  const icon = glass(page).locator('.wos-card-icon')
  expect((await beside()).left).toBeCloseTo(35, 0)
  await expect(icon).toHaveCSS('opacity', '1')
  await chooseLook(page, CardLook.SideBySide)
  await expect(icon).toHaveCSS('opacity', '0')
  const { left, right } = await beside()
  expect(left).toBeCloseTo(right, 0)
  expect(left).toBeGreaterThan(35)
})

test('the card with focus is marked for a keyboard, and not for a finger', async ({ page }) => {
  await openDesktop(page)
  await openTerminals(page, 3)
  const marked = page.locator('.wos-win[data-wm-card-focused]')
  await appPill(page).tap()
  await expect(card(page, 'terminal-3')).toBeFocused()
  await restingBox(card(page, 'terminal-3'))
  await expect(marked).toHaveCount(0)
  await page.keyboard.press('Shift+Tab')
  await expect(marked).toHaveAttribute('data-window-id', 'terminal-2')
  await page.keyboard.press('Escape')
  await expect(marked).toHaveCount(0)

  // The keys that open it count too.
  await openOverview(page)
  await expect(marked).toHaveAttribute('data-window-id', 'terminal-3')
  await tapAt(page, await visiblePart(card(page, 'terminal-2')))
  await expectFront(page, 'terminal-2')
})
