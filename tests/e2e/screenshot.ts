import type { Locator, Page } from '@playwright/test'

/** Keep the decoded pixels in the browser so each test returns only its samples. */
export async function screenshotCanvas(target: Page | Locator) {
  const page = 'page' in target ? target.page() : target
  const png = (await target.screenshot({ scale: 'css' })).toString('base64')
  return page.evaluateHandle(async (data) => {
    const image = new Image()
    image.src = 'data:image/png;base64,' + data
    await image.decode()
    const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d')!
    ctx.drawImage(image, 0, 0)
    return ctx
  }, png)
}
