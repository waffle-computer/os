import { expect, type Page } from '@playwright/test'
import { installBinary, screen, start, submit } from './console'
import {
  buildPointerLockGuestWasm,
  POINTER_LOCK_TITLE,
  PointerLockMarker,
} from './pointer-lock-guest'
import { test } from './workspace'

const CANVAS = '.wayland-window .wayland-canvas'
const GUEST_PATH = '/home/user/wl-lock'
const MOTION_STEPS = 6
const WINDOW_SHIFT = 'translate(400px, 200px)'
const OUTSIDE_SURFACE_PX = 8
const CHROMIUM_WINDOW_BOUNDS = { left: 1, top: 1 } as const

type Point = { readonly x: number; readonly y: number }

/** Whether the document's Pointer Lock element is the Wayland surface canvas. */
function canvasLocked(page: Page): Promise<boolean> {
  return page.evaluate(
    (selector) => document.pointerLockElement === document.querySelector(selector),
    CANVAS,
  )
}

/**
 * Offsets the Wayland window with CSS `transform`, or clears the offset with `null`. The window
 * manager positions frames with `translate`, which `transform` composes with.
 */
function shiftWindow(page: Page, transform: string | null) {
  return page.evaluate((value) => {
    const win = document.querySelector<HTMLElement>('.wayland-window')
    if (win) win.style.transform = value ?? ''
  }, transform)
}

// Chromium's headless shell always reports its native cursor at screen (0, 0).
// With that point inside the window, Pointer Lock keeps trying to recenter it.
// Each attempt synthesizes another move at the origin, starving frames even on
// a bare canvas. Keep the origin outside the browser so only real input arrives.
test.beforeEach(async ({ page, browserName }) => {
  if (browserName !== 'chromium') return
  const cdp = await page.context().newCDPSession(page)
  try {
    const { windowId } = await cdp.send('Browser.getWindowForTarget')
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: CHROMIUM_WINDOW_BOUNDS })
  } finally {
    await cdp.detach()
  }
})

async function launchGuest(page: Page) {
  await start(page)
  await installBinary(page, GUEST_PATH, await buildPointerLockGuestWasm())
  await submit(page, './wl-lock')
  const win = page.locator('.wayland-window').first()
  await expect(win.locator('.wayland-title')).toHaveText(POINTER_LOCK_TITLE)
  // The window maps before the guest asks for the lock; click only once the lock exists.
  await expect.poll(() => screen(page)).toContain(PointerLockMarker.Ready)
  // Measure the surface once its opening transform has finished.
  await win.evaluate((el) => Promise.allSettled(el.getAnimations().map((a) => a.finished)))
  const box = await page.locator(CANVAS).boundingBox()
  if (!box) throw new Error('pointer lock canvas has no box')
  return { center: { x: box.x + box.width / 2, y: box.y + box.height / 2 }, box }
}

async function closeGuest(page: Page) {
  // A presented client has no title bar; the close chord sends it xdg_toplevel.close.
  await page.keyboard.press('Alt+Shift+Q')
  await expect(page.locator('.wayland-window')).toHaveCount(0)
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
}

/** How often the client was told that it has the lock. */
async function locksReported(page: Page): Promise<number> {
  const lines = (await screen(page)).split('\n')
  return lines.filter((line) => line.trim() === PointerLockMarker.Locked).length
}

/**
 * Clicks the surface and waits until both the client and the browser report the lock. The browser
 * alone says too little: Firefox may move the pointer out of the window while it grants a lock, which
 * the page then gives back and asks for again.
 */
async function clickToLock(page: Page, center: Point) {
  const before = await locksReported(page)
  await page.mouse.click(center.x, center.y)
  await expect.poll(() => locksReported(page)).toBe(before + 1)
  await expect.poll(() => canvasLocked(page)).toBe(true)
}

/** Clicks the surface, and holds the page's request for the lock until the returned call. */
async function clickWithHeldLock(page: Page, center: Point): Promise<() => Promise<void>> {
  await page.evaluate(() => {
    const request = Element.prototype.requestPointerLock
    const held: (() => Promise<void>)[] = []
    Reflect.set(window, 'heldLockCount', () => held.length)
    Reflect.set(window, 'releaseHeldLocks', async () => {
      Element.prototype.requestPointerLock = request
      await Promise.allSettled(held.splice(0).map((release) => release()))
    })
    Element.prototype.requestPointerLock = function (this: Element, options?: PointerLockOptions) {
      return new Promise<void>((resolve, reject) => {
        held.push(() => request.call(this, options).then(resolve, reject))
      })
    }
  })
  await page.mouse.click(center.x, center.y)
  await expect
    .poll(() =>
      page.evaluate(() => Reflect.apply(Reflect.get(window, 'heldLockCount'), window, [])),
    )
    .toBe(1)
  return () =>
    page.evaluate(() => Reflect.apply(Reflect.get(window, 'releaseHeldLocks'), window, []))
}

/** While locked every click lands on the canvas, so release before using the window chrome. */
async function releaseAndClose(page: Page) {
  await page.evaluate(() => document.exitPointerLock())
  await expect.poll(() => canvasLocked(page)).toBe(false)
  await closeGuest(page)
}

test('a Wayland client locks the pointer, receives relative motion and is unlocked when the user exits', async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName === 'webkit',
    'headless WebKit rejects requestPointerLock (WrongDocumentError); covered by the denial test',
  )
  const { center } = await launchGuest(page)

  // The click supplies the user activation Pointer Lock needs and focuses the window.
  await clickToLock(page, center)

  for (let step = 1; step <= MOTION_STEPS; step++) {
    await page.mouse.move(center.x + step * 3, center.y + step * 2)
  }
  await expect.poll(() => screen(page)).toContain(PointerLockMarker.Relative)
  expect(await screen(page)).not.toContain(PointerLockMarker.Unlocked)

  // A locked press still reaches the client after the window moves away from the
  // pointer's frozen position.
  await shiftWindow(page, WINDOW_SHIFT)
  await page.mouse.down()
  await page.mouse.up()
  await expect.poll(() => screen(page)).toContain(PointerLockMarker.LockedPress)
  await shiftWindow(page, null)

  // Escape is the browser's unlock gesture. Headless engines deliver it to the page instead, which
  // then ends the lock itself.
  await page.keyboard.press('Escape')
  await expect.poll(() => screen(page)).toContain(PointerLockMarker.Unlocked)
  await expect.poll(() => canvasLocked(page)).toBe(false)

  // A persistent lock re-arms only on a fresh click inside the surface.
  await clickToLock(page, center)

  await releaseAndClose(page)
})

test('a pointer that leaves the surface while Pointer Lock is being acquired is not locked', async ({
  page,
  browserName,
}) => {
  test.skip(browserName === 'webkit', 'headless WebKit rejects requestPointerLock')
  const { center, box } = await launchGuest(page)
  const releaseLocks = await clickWithHeldLock(page, center)
  await page.mouse.move(box.x + box.width + OUTSIDE_SURFACE_PX, center.y)
  await expect.poll(() => screen(page)).toContain(PointerLockMarker.Left)
  // The browser may still grant the abandoned request; the page exits it without reporting.
  await releaseLocks()
  await expect.poll(() => canvasLocked(page)).toBe(false)
  expect(await screen(page)).not.toContain(PointerLockMarker.Locked)

  // Back inside, with requests no longer held, a click locks as usual.
  await clickToLock(page, center)
  await releaseAndClose(page)
})

test('Escape wins over a Pointer Lock that the browser grants after it', async ({
  page,
  browserName,
}) => {
  test.skip(browserName === 'webkit', 'headless WebKit rejects requestPointerLock')
  const { center } = await launchGuest(page)
  const releaseLocks = await clickWithHeldLock(page, center)
  await page.keyboard.press('Escape')
  await releaseLocks()
  await expect.poll(() => canvasLocked(page)).toBe(false)
  // Movement alone does not ask for the lock again.
  await page.mouse.move(center.x + MOTION_STEPS, center.y)
  await page.mouse.move(center.x, center.y)
  expect(await canvasLocked(page)).toBe(false)
  expect(await screen(page)).not.toContain(PointerLockMarker.Locked)

  await clickToLock(page, center)
  await releaseAndClose(page)
})

test('a denied Pointer Lock leaves the client unlocked and the session usable', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'webkit', 'only headless WebKit denies Pointer Lock')
  const { center } = await launchGuest(page)
  await page.mouse.click(center.x, center.y)
  await page.mouse.move(center.x + 5, center.y + 5)
  await page.mouse.move(center.x + 9, center.y + 7)
  await expect.poll(() => screen(page)).toContain(PointerLockMarker.Relative)
  expect(await canvasLocked(page)).toBe(false)
  await closeGuest(page)
  expect(await screen(page)).not.toContain(PointerLockMarker.Locked)
})
