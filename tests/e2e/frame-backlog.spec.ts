import { expect } from '@playwright/test'
import { runGuest, shownSurfaces } from './shown-surfaces'
import { buildFastSubsurfaceGuestWasm, DRAWN_TITLE } from './subsurface-guests'
import { watchFrames } from './worker-messages'
import { test } from './workspace'

const FRAMES = 200
const SUBSURFACE = 13
const BLUE = [255, 32, 16]
const RED = [16, 32, 255]
const FIRST = { commitSeq: 1, bgr: BLUE }
const READ_AHEAD = { commitSeq: 2, bgr: BLUE }
const LAST = { commitSeq: FRAMES + 2, bgr: RED }
const LAST_PICTURE = { 10: ['10 red at 0,0', '13 red at 40,30'] }

for (const { name, isSynchronized, hides } of [
  { name: 'a hidden tab keeps one frame of a subsurface', isSynchronized: false, hides: true },
  { name: 'a hidden tab keeps one frame of a window', isSynchronized: true, hides: true },
  { name: 'a page on screen does not trail its client', isSynchronized: true, hides: false },
]) {
  test(`${name} that draws without waiting`, async ({ page }) => {
    await watchFrames(page, SUBSURFACE, DRAWN_TITLE, hides)
    await runGuest(page, await buildFastSubsurfaceGuestWasm(FRAMES, isSynchronized))
    const report = () => page.evaluate(() => window.frameBacklog.report())
    await expect.poll(async () => (await report()).isDrawn).toBe(true)
    if (hides) {
      expect((await report()).received).toEqual([FIRST])
      await page.evaluate(() => window.frameBacklog.showTab())
    }

    await expect.poll(() => shownSurfaces(page)).toEqual(LAST_PICTURE)
    const { received, mostWaiting } = await report()
    expect(mostWaiting).toBe(1)
    if (hides) expect(received).toEqual([FIRST, READ_AHEAD, LAST])
  })
}
