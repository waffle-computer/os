import { expect } from '@playwright/test'
import { openDesktop } from './desktop'
import { card, glass, openOverview, openTerminals, PHONE, snapshot, visiblePart } from './phone'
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
