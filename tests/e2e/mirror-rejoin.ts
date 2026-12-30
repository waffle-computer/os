import { expect, type Page } from '@playwright/test'
import { RecoveryBanner } from '../../src/ui/recovery'
import { confirmBar, current, halted } from './workspace'

/** Ends the follower's copies. Hiding the page only pauses them, and it goes on with the same ones. */
export async function leaveLeader(page: Page) {
  const session = await current(page)
  await session.evaluate((s) => s.close())
  await halted(page)
}

/** Follows the leader again, whose terminals then come as new copies. */
export async function rejoinLeader(page: Page) {
  await page.bringToFront()
  await page.keyboard.press('Enter')
}

/** Follows the leader again and runs `waiting` while the page still says that it waits. */
export async function rejoinWhile(page: Page, waiting: () => Promise<void>) {
  const session = await current(page)
  // A console without a display takes no copy, so the notice stays.
  const attach = await session.evaluateHandle((s) => {
    const { output } = s
    s.output = undefined
    return () => void (s.output = output)
  })
  await rejoinLeader(page)
  await expect(confirmBar(page, RecoveryBanner.Following)).toBeVisible()
  await waiting()
  await attach.evaluate((restore) => restore())
}
