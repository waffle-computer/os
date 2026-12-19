import { expect } from '@playwright/test'
import { FIRST_TERMINAL, openDesktop, rectOf, windowFrame } from './desktop'
import { expectNoDrag, take } from './drag'
import { test } from './workspace'

test('a final mouse move with no buttons before pointerup still drops the window', async ({
  page,
}) => {
  await openDesktop(page)
  const id = FIRST_TERMINAL
  const start = await rectOf(page, id)
  const from = await take(page, id)
  const frame = windowFrame(page, id)
  const dx = -70
  const dy = -78
  await page.mouse.move(from.x + dx, from.y + dy, { steps: 5 })

  // Replay Chromium's capture loss and last move ahead of the real release. Dispatch both
  // in window capture so a rendering step cannot fall between them and the document's listener.
  await frame.evaluate((element) => {
    const beforeRelease = (up: PointerEvent) => {
      const final = {
        bubbles: true,
        pointerType: up.pointerType,
        pointerId: up.pointerId,
        isPrimary: up.isPrimary,
        button: -1,
        buttons: 0,
        clientX: up.clientX - 2,
        clientY: up.clientY - 2,
      }
      element.dispatchEvent(new PointerEvent('lostpointercapture', final))
      element.dispatchEvent(new PointerEvent('pointermove', final))
    }
    window.addEventListener('pointerup', beforeRelease, { capture: true, once: true })
  })
  await page.mouse.up()
  await expectNoDrag(page)
  expect(await frame.boundingBox()).toMatchObject({ x: start.x + dx, y: start.y + dy })
})
