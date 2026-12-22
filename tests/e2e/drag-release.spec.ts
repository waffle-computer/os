import { expect, type Locator } from '@playwright/test'
import { FIRST_TERMINAL, openDesktop, rectOf, windowFrame } from './desktop'
import { expectNoDrag, releaseAfterCaptureLoss, take } from './drag'
import { clientSize, expectClientFills, openClient } from './resizable-window'
import { test } from './workspace'

async function loseCaptureBeforeRelease(target: Locator) {
  // Replay Chromium's capture loss and last move ahead of the real release. Dispatch both
  // in window capture so a rendering step cannot fall between them and the document's listener.
  await target.evaluate((element) => {
    const beforeRelease = (up: PointerEvent) => {
      const before = (distance: number) => ({
        bubbles: true,
        pointerType: up.pointerType,
        pointerId: up.pointerId,
        isPrimary: up.isPrimary,
        button: -1,
        buttons: 0,
        clientX: up.clientX - distance,
        clientY: up.clientY - distance,
      })
      element.dispatchEvent(new PointerEvent('lostpointercapture', before(4)))
      element.dispatchEvent(new PointerEvent('pointermove', before(2)))
    }
    window.addEventListener('pointerup', beforeRelease, { capture: true, once: true })
  })
}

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

  await loseCaptureBeforeRelease(frame)
  await page.mouse.up()
  await expectNoDrag(page)
  expect(await frame.boundingBox()).toMatchObject({ x: start.x + dx, y: start.y + dy })
})

const ResizeReleaseMode = {
  Direct: 'direct',
  SyntheticCaptureLoss: 'synthetic',
  RawButtonlessMove: 'raw',
} as const

type ResizeReleaseModeValue = (typeof ResizeReleaseMode)[keyof typeof ResizeReleaseMode]

const RESIZE_MODES: readonly { readonly mode: ResizeReleaseModeValue; readonly label: string }[] = [
  { mode: ResizeReleaseMode.Direct, label: 'without another move' },
  { mode: ResizeReleaseMode.SyntheticCaptureLoss, label: 'after losing capture' },
  {
    mode: ResizeReleaseMode.RawButtonlessMove,
    label: 'after Chromium rAF-aligned buttonless capture loss',
  },
]

for (const { mode, label } of RESIZE_MODES) {
  test(`a resize takes the release position ${label}`, async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'CDP can release at a new point without a preceding move')
    await openDesktop(page)
    const id = await openClient(page)
    const edge = windowFrame(page, id).locator('.wos-resize-se')
    const box = (await edge.boundingBox())!
    const x = Math.round(box.x + box.width / 2)
    const y = Math.round(box.y + box.height / 2)
    const start = await clientSize(page)
    const session = await page.context().newCDPSession(page)
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 13, y + 7, {
      steps: mode === ResizeReleaseMode.RawButtonlessMove ? 3 : 1,
    })
    await expect
      .poll(() => clientSize(page))
      .toEqual({ width: start.width + 13, height: start.height + 7 })
    if (mode === ResizeReleaseMode.SyntheticCaptureLoss) await loseCaptureBeforeRelease(edge)
    const release = { x: x + 35, y: y + 25 }
    if (mode === ResizeReleaseMode.RawButtonlessMove) {
      await releaseAfterCaptureLoss(page, session, { move: { x: x + 28, y: y + 18 }, release })
    } else {
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        button: 'left',
        buttons: 0,
        ...release,
        clickCount: 1,
      })
    }
    await expect
      .poll(() => clientSize(page))
      .toEqual({ width: start.width + 35, height: start.height + 25 })
    await expectClientFills(page, id)
  })
}
