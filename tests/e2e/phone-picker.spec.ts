import { expect } from '@playwright/test'
import { FIRST_TERMINAL, openDesktop } from './desktop'
import {
  card,
  centre,
  drag,
  expectCentred,
  glass,
  liftTouch,
  openOverview,
  openTerminals,
  PHONE,
  restingBox,
  SLOW,
  snapshot,
  visiblePart,
} from './phone'
import { test } from './workspace'

test.use(PHONE)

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
