import { expect, test } from '@playwright/test'
import { build } from 'vite'

declare const compositorPopup: typeof import('./compositor-popup')

test('a standalone compositor routes a press to the popup over its parent window', async ({
  page,
}) => {
  const result = await build({
    configFile: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: { entry: 'tests/e2e/compositor-popup.ts', name: 'compositorPopup', formats: ['iife'] },
    },
  })
  const bundle = Array.isArray(result) ? result[0] : result
  if (!bundle || !('output' in bundle)) throw Error('Missing compositor fixture')
  const styles = bundle.output.find((file) => file.fileName.endsWith('.css'))
  if (styles?.type !== 'asset' || typeof styles.source !== 'string')
    throw Error('Missing desktop CSS')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.setContent('<!doctype html><title>Standalone compositor</title>')
  await page.addStyleTag({ content: styles.source })
  await page.addScriptTag({ content: bundle.output[0].code })
  const fixture = await page.evaluateHandle(() => compositorPopup.mount())
  try {
    await expect(page.locator('.wos-wm .wos-win canvas')).toBeVisible()
    const menuSurface = await fixture.evaluate((app) => app.openMenu())
    const popup = page.locator('body > .wos-popup-layer .wayland-popup canvas')
    await expect(popup).toBeVisible()
    const { x, y } = await popup.evaluate((canvas) => {
      const rect = canvas.getBoundingClientRect()
      const x = rect.x + rect.width / 2
      const y = rect.y + rect.height / 2
      const stack = document.elementsFromPoint(x, y)
      if (!stack.some((el) => el.matches('.wos-win canvas'))) throw Error('Popup missed the window')
      return { x, y }
    })
    await page.mouse.click(x, y)
    expect(await fixture.evaluate((app) => app.pressed)).toEqual([menuSurface])
  } finally {
    await fixture.evaluate((app) => app.dispose())
  }
})
