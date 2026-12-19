import type { Page } from '@playwright/test'
import { installBinary, submit } from './console'
import { openDesktop } from './desktop'

/**
 * Each window and popup by its surface, with the canvases it shows from the bottom to the top:
 * their surface, the colour in their middle and their place.
 */
export function shownSurfaces(page: Page): Promise<Record<string, string[]>> {
  return page.evaluate(() => {
    const colours: Record<string, string> = { '255,32,16': 'red', '16,32,255': 'blue' }
    const colourOf = (canvas: HTMLCanvasElement): string => {
      if (canvas.width === 0 || canvas.height === 0) return 'empty'
      const probe = new OffscreenCanvas(canvas.width, canvas.height).getContext('2d')!
      probe.drawImage(canvas, 0, 0)
      const [r, g, b] = probe.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data
      return colours[`${r},${g},${b}`] ?? `${r},${g},${b}`
    }
    const layersOf = (host: Element): string[] => {
      const origin = host.getBoundingClientRect()
      return Array.from(host.querySelectorAll('canvas'))
        .filter((canvas) => canvas.checkVisibility({ visibilityProperty: true }))
        .toSorted((a, b) => Number(a.style.zIndex) - Number(b.style.zIndex))
        .map((canvas) => {
          const { left, top } = canvas.getBoundingClientRect()
          const at = `${Math.round(left - origin.left)},${Math.round(top - origin.top)}`
          return `${canvas.dataset.surface} ${colourOf(canvas)} at ${at}`
        })
    }
    const hosts = Array.from(document.querySelectorAll('.wayland-surface-host'))
    return Object.fromEntries(
      hosts.map((host) => {
        const root = host.closest<HTMLElement>('[data-surface]')
        return [root?.dataset.surface ?? 'none', layersOf(host)]
      }),
    )
  })
}

/** Opens the desktop and starts a Wayland client in it. */
export async function runGuest(page: Page, guest: Uint8Array): Promise<void> {
  await openDesktop(page)
  await startGuest(page, guest)
}

/** Starts a Wayland client from the terminal in front. */
export async function startGuest(page: Page, guest: Uint8Array): Promise<void> {
  await installBinary(page, '/home/user/wl-guest', guest)
  await submit(page, './wl-guest')
}

/** Tells the guest to go on, with a click at a place in its window that has no subsurface. */
export async function clickWindow(
  page: Page,
  surface = 10,
  position = { x: 8, y: 56 },
): Promise<void> {
  const canvas = page.locator(`.wayland-window .wayland-canvas[data-surface="${surface}"]`)
  await canvas.click({ position })
}
