import { expect } from '@playwright/test'
import { FIRST_TERMINAL, openDesktop, rectOf, windowFrame } from './desktop'
import { expectNoDrag, take } from './drag'
import { test } from './workspace'

test('a final mouse move with no buttons before pointerup still drops the window', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Uses Chromium input dispatch to release capture')
  await openDesktop(page)
  const id = FIRST_TERMINAL
  const start = await rectOf(page, id)
  const from = await take(page, id)
  const frame = windowFrame(page, id)
  const x = from.x - 72
  const y = from.y - 80
  await page.mouse.move(x + 2, y + 2, { steps: 5 })
  const trace = await page.evaluateHandle(() => {
    const seen: string[] = []
    const record = (event: PointerEvent) => {
      if (event.buttons === 0) seen.push(event.type)
    }
    window.addEventListener('lostpointercapture', record, true)
    window.addEventListener('pointermove', record, true)
    window.addEventListener('pointerup', record, true)
    return seen
  })

  // Deliver both events together. Chromium releases capture before the move reaches the page.
  const session = await page.context().newCDPSession(page)
  try {
    await Promise.all([
      session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 }),
      page.mouse.up(),
    ])
  } finally {
    await session.detach()
  }
  await expectNoDrag(page)
  expect(await trace.jsonValue()).toEqual(['lostpointercapture', 'pointermove', 'pointerup'])
  expect(await frame.boundingBox()).toMatchObject({ x: start.x - 70, y: start.y - 78 })
})
