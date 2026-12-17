import type { Page } from '@playwright/test'

/**
 * Makes `visualViewport` report what a phone reports when its keyboard opens (`height`), the page
 * scrolls under it (`offsetTop`) or the user pinches (`scale`), and fires the event it would.
 */
export function emulateVisualViewport(
  page: Page,
  height: number,
  offsetTop: number,
  scale: number,
): Promise<void> {
  return page.evaluate(
    ({ height, offsetTop, scale }) => {
      const viewport = window.visualViewport!
      Object.defineProperties(viewport, {
        height: { value: height, configurable: true },
        offsetTop: { value: offsetTop, configurable: true },
        scale: { value: scale, configurable: true },
      })
      viewport.dispatchEvent(new Event(offsetTop ? 'scroll' : 'resize'))
    },
    { height, offsetTop, scale },
  )
}
