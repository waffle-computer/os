import { expect, type Page } from '@playwright/test'
import { installBinary, submit } from './console'
import { FIRST_TERMINAL, openDesktop, windowFrame } from './desktop'
import {
  card,
  cardOrder,
  centre,
  coversOf,
  expectCentred,
  expectNear,
  glass,
  heldInk,
  heldWindow,
  liftTouch,
  moveTouch,
  openOverview,
  openTerminals,
  PHONE,
  pickUpCard,
  restingBox,
  snapshot,
  visiblePart,
  WIDTH,
  type Point,
} from './phone'
import { buildWaylandInteractiveGuestWasm } from './wayland-interactive'
import { test } from './workspace'

test.use(PHONE)

/** Longer than a dropped card takes to settle. */
const LANDING_FRAMES = 60

const terminals = (count: number) => Array.from({ length: count }, (_, i) => `terminal-${i + 1}`)
const overviewOpen = async (page: Page) => (await snapshot(page)).overviewOpen

/** Opens the picker, and pans it to card `id`. */
async function openOn(page: Page, id: string): Promise<void> {
  await openOverview(page)
  await card(page, id).focus()
  await expectCentred(card(page, id))
  await restingBox(card(page, id))
}

/** The distance between neighbouring cards now, from two that are neither held nor beside it. */
async function pitch(page: Page, left: string, right: string): Promise<number> {
  await restingBox(card(page, right))
  return (await centre(card(page, right))).x - (await centre(card(page, left))).x
}

test('a held card goes where it is dropped, and stays there as apps switch', async ({ page }) => {
  await openDesktop(page)
  await openTerminals(page, 4)
  await openOn(page, 'terminal-2')
  const full = (await card(page, FIRST_TERMINAL).boundingBox())!.width
  const from = await visiblePart(card(page, FIRST_TERMINAL))
  await pickUpCard(page, FIRST_TERMINAL, from)
  const step = await pitch(page, 'terminal-2', 'terminal-3')
  // The strip zooms out until three whole cards fit.
  expect(step).toBeLessThanOrEqual(WIDTH / 2 - 60)
  expect((await card(page, 'terminal-2').boundingBox())!.width).toBeLessThan(full * 0.6)

  const to = { x: from.x + 2 * step, y: from.y - 30 }
  const held = (await centre(card(page, FIRST_TERMINAL))).x
  await moveTouch(page, from, to)
  // It follows the finger, and both cards it passed have made room.
  await expect
    .poll(async () => (await centre(card(page, FIRST_TERMINAL))).x)
    .toBeCloseTo(held + 2 * step, 0)
  await expect
    .poll(async () => (await centre(card(page, 'terminal-3'))).x)
    .toBeLessThan(from.x + step)
  expect((await snapshot(page)).windowIds).toEqual(terminals(4))

  await liftTouch(page, to)
  const order = ['terminal-2', 'terminal-3', FIRST_TERMINAL, 'terminal-4']
  await expect.poll(() => cardOrder(page)).toEqual(order)
  expect((await snapshot(page)).windowIds).toEqual(order)
  await expectCentred(card(page, FIRST_TERMINAL))
  await expect(heldWindow(page)).toHaveCount(0)
  await expect
    .poll(async () => Math.round((await card(page, FIRST_TERMINAL).boundingBox())!.width))
    .toBe(Math.round(full))
  expect(await overviewOpen(page)).toBe(true)
  await expect(page.locator('.wos-wm-announcement')).toHaveText(/^.+, 3 of 4$/)

  for (const id of ['terminal-4', 'terminal-2']) {
    await card(page, id).focus()
    await page.keyboard.press('Enter')
    await expect.poll(async () => (await snapshot(page)).focusedId).toBe(id)
    await openOn(page, id)
    expect(await cardOrder(page)).toEqual(order)
  }
})

test('a card at one end of eight goes to the other end by the edge of the screen', async ({
  page,
}) => {
  await openDesktop(page)
  await openTerminals(page, 8)
  const ids = terminals(8)
  await openOn(page, FIRST_TERMINAL)
  const carry = async (x: number) => {
    const from = await visiblePart(card(page, FIRST_TERMINAL))
    const to = { x, y: from.y }
    await pickUpCard(page, FIRST_TERMINAL, from)
    await moveTouch(page, from, to)
    const beside = card(page, x === 0 ? 'terminal-2' : 'terminal-8')
    // The last card it passes is all on screen once the strip stops, on either side.
    await expect
      .poll(async () => {
        const box = (await beside.boundingBox())!
        return box.x >= 0 && box.x + box.width <= WIDTH
      })
      .toBe(true)
    await restingBox(beside)
    await liftTouch(page, to)
  }
  await carry(WIDTH)
  await expect.poll(() => cardOrder(page)).toEqual(ids.slice(1).concat(FIRST_TERMINAL))
  await expectCentred(card(page, FIRST_TERMINAL))
  await restingBox(card(page, FIRST_TERMINAL))
  await carry(0)
  await expect.poll(() => cardOrder(page)).toEqual(ids)
  await expectCentred(card(page, FIRST_TERMINAL))
})

test('a hold that ends where it began, or with Escape, changes nothing', async ({ page }) => {
  await openDesktop(page)
  await openTerminals(page, 3)
  await openOn(page, 'terminal-2')
  const at = await visiblePart(card(page, 'terminal-2'))
  await pickUpCard(page, 'terminal-2', at)
  await liftTouch(page, at)
  await expect(heldWindow(page)).toHaveCount(0)
  await expectCentred(card(page, 'terminal-2'))
  expect(await overviewOpen(page)).toBe(true)

  await restingBox(card(page, 'terminal-2'))
  const away = { x: at.x + 100, y: at.y }
  await pickUpCard(page, 'terminal-2', at)
  await moveTouch(page, at, away)
  await page.keyboard.press('Escape')
  await expect(heldWindow(page)).toHaveCount(0)
  await expectCentred(card(page, 'terminal-2'))
  await liftTouch(page, away)
  expect(await overviewOpen(page)).toBe(true)
  expect(await cardOrder(page)).toEqual(terminals(3))
  expect((await snapshot(page)).windowIds).toEqual(terminals(3))
})

test('a held card, its title and its border are over every other card until it lands', async ({
  page,
}) => {
  await openDesktop(page)
  await openTerminals(page, 3)
  await openOn(page, 'terminal-3')
  const at = await visiblePart(card(page, 'terminal-3'))
  const all = { title: 1, border: 1 }
  /** Holds the last card partly over a neighbour: `+ Term` to its right, an app to its left. */
  const holdOver = async (dx: number, dy: number) => {
    await pickUpCard(page, 'terminal-3', at)
    const to = { x: at.x + dx, y: at.y + dy }
    await moveTouch(page, at, to)
    await restingBox(card(page, 'terminal-3'))
    await restingBox(card(page, 'terminal-2'))
    return to
  }
  for (const [dx, dy] of [
    [60, 90],
    [60, -40],
    [-60, 90],
    [-60, -40],
  ] as const) {
    const to = await holdOver(dx, dy)
    expect(await heldInk(page, 'terminal-3')).toEqual(all)
    const landing = coversOf(page, 'terminal-3', LANDING_FRAMES)
    if (dy > 0) await liftTouch(page, to)
    else await page.keyboard.press('Escape')
    expect(await landing).toEqual([])
    await expect(heldWindow(page)).toHaveCount(0)
    await liftTouch(page, to)
    await expectCentred(card(page, 'terminal-3'))
    await restingBox(card(page, 'terminal-3'))
  }
})

test('a shortcut moves the focused card, which keeps focus and says where it is', async ({
  page,
}) => {
  await openDesktop(page)
  await openTerminals(page, 3)
  await openOn(page, 'terminal-2')
  const place = page.locator('.wos-wm-announcement')
  for (const { key, order, says } of [
    { key: 'ArrowRight', order: [FIRST_TERMINAL, 'terminal-3', 'terminal-2'], says: /, 3 of 3$/ },
    { key: 'ArrowLeft', order: terminals(3), says: /, 2 of 3$/ },
    { key: 'ArrowLeft', order: ['terminal-2', FIRST_TERMINAL, 'terminal-3'], says: /, 1 of 3$/ },
  ]) {
    await page.keyboard.press(`Alt+Shift+${key}`)
    await expect.poll(() => cardOrder(page)).toEqual(order)
    await expect(card(page, 'terminal-2')).toBeFocused()
    await expectCentred(card(page, 'terminal-2'))
    await expect(place).toHaveText(says)
  }
  // Tab follows the new order.
  await page.keyboard.press('Tab')
  await expect(card(page, FIRST_TERMINAL)).toBeFocused()
})

test('a real touch that rests picks a card up and carries it', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Only Chromium lets a test hold a real touch down')
  await openDesktop(page)
  await openTerminals(page, 3)
  await openOn(page, 'terminal-2')
  const cdp = await page.context().newCDPSession(page)
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', at?: Point) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: at ? [at] : [] })
  const from = await visiblePart(card(page, 'terminal-2'))
  await touch('touchStart', from)
  await expect(heldWindow(page)).toHaveAttribute('data-window-id', 'terminal-2')
  // Chromium takes its own long press a little later, and leaves the touch alone.
  await page.waitForTimeout(800)
  for (let dx = 10; dx <= 110; dx += 10) await touch('touchMove', { x: from.x + dx, y: from.y })
  await touch('touchEnd')
  await expect.poll(() => cardOrder(page)).toEqual([FIRST_TERMINAL, 'terminal-3', 'terminal-2'])
  expect(await overviewOpen(page)).toBe(true)
})

test('an input method opens by the text once the picker closes', async ({ page }) => {
  await openDesktop(page)
  await installBinary(page, '/home/user/wl-ime', await buildWaylandInteractiveGuestWasm())
  await submit(page, '/home/user/wl-ime')
  await expect(page.locator('.wayland-window')).toBeVisible()
  const id = (await page.locator('.wayland-window').getAttribute('data-window-id'))!
  const input = page.locator('.wos-ime-input')
  const at = async () => {
    const { x, y } = (await input.boundingBox())!
    return { x: Math.round(x), y: Math.round(y) }
  }
  // The guest also opens a popup, which has a surface host of its own.
  const area = page.locator('.wayland-surface-host[data-toplevel]')
  /** The guest puts its text cursor here on its surface. */
  const cursor = { x: 8, y: 10 }
  const byText = async () => {
    const box = (await area.boundingBox())!
    return { x: Math.round(box.x + cursor.x), y: Math.round(box.y + cursor.y) }
  }
  await expect.poll(async () => (await snapshot(page)).imeEnabled).toBe(true)
  await expect.poll(at).toEqual(await byText())
  const open = await at()

  await openOverview(page)
  await restingBox(card(page, id))
  await page.keyboard.press('Escape')
  await expect(glass(page)).toBeHidden()
  await expect.poll(async () => (await windowFrame(page, id).boundingBox())!.x).toBe(0)
  await restingBox(windowFrame(page, id))
  expectNear((await at()).x, open.x)
  await expect.poll(at).toEqual(open)
})
