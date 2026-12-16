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
/** How far past the viewport origin the surface's top-left corner sits during each test. */
const ORIGIN_INSET_PX = 8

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

async function canvasBox(page: Page) {
  const box = await page.locator(CANVAS).boundingBox()
  if (!box) throw new Error('pointer lock canvas has no box')
  return box
}

/**
 * Starts the guest and returns the surface's center and the transform that keeps the surface
 * over the viewport origin.
 *
 * Headless Chromium keeps its own cursor at the viewport origin, because Playwright's mouse
 * moves the page's pointer but not that cursor. When Pointer Lock engages, Chromium
 * dispatches a pointer move to that cursor, sometimes before the grant. A surface elsewhere
 * would really lose the pointer, and the compositor would rightly cancel the lock. Covering
 * the origin keeps Chromium's cursor and the test's pointer on the same surface. Console mode
 * presents the client from the viewport origin; Desktop mode's top bar holds the origin.
 */
async function launchGuest(page: Page) {
  await start(page)
  await installBinary(page, GUEST_PATH, await buildPointerLockGuestWasm())
  await submit(page, './wl-lock')
  const win = page.locator('.wayland-window').first()
  await expect(win.locator('.wayland-title')).toHaveText(POINTER_LOCK_TITLE)
  // The window maps before the guest asks for the lock; click only once the lock exists.
  await expect.poll(() => screen(page)).toContain(PointerLockMarker.Ready)
  // The window fades in with a `transform` animation, which would override the offset below.
  await win.evaluate((el) => Promise.allSettled(el.getAnimations().map((a) => a.finished)))
  const mapped = await canvasBox(page)
  const cover = `translate(${-(mapped.x + ORIGIN_INSET_PX)}px, ${-(mapped.y + ORIGIN_INSET_PX)}px)`
  await shiftWindow(page, cover)
  const box = await canvasBox(page)
  expect(box.x).toBeLessThan(0)
  expect(box.y).toBeLessThan(0)
  return { center: { x: box.x + box.width / 2, y: box.y + box.height / 2 }, cover, box }
}

/** Returns the window to where the window manager placed it and asks the client to quit. */
async function closeGuest(page: Page) {
  await shiftWindow(page, null)
  // A presented client has no title bar; the close chord sends it xdg_toplevel.close.
  await page.keyboard.press('Alt+Shift+Q')
  await expect(page.locator('.wayland-window')).toHaveCount(0)
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
}

/** Clicks the surface and waits until both the client and the browser report the lock. */
async function clickToLock(page: Page, center: Point) {
  await page.mouse.click(center.x, center.y)
  await expect.poll(() => screen(page)).toContain(PointerLockMarker.Locked)
  await expect.poll(() => canvasLocked(page)).toBe(true)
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
  const { center, cover } = await launchGuest(page)

  // The click supplies the user activation Pointer Lock needs and focuses the window.
  await clickToLock(page, center)

  for (let step = 1; step <= MOTION_STEPS; step++) {
    await page.mouse.move(center.x + step * 3, center.y + step * 2)
  }
  await expect.poll(() => screen(page)).toContain(PointerLockMarker.Relative)
  expect(await screen(page)).not.toContain(PointerLockMarker.Unlocked)

  // A locked press still reaches the client after the window moves away from the
  // pointer's frozen position.
  await shiftWindow(page, `${cover} ${WINDOW_SHIFT}`)
  await page.mouse.down()
  await page.mouse.up()
  await expect.poll(() => screen(page)).toContain(PointerLockMarker.LockedPress)
  await shiftWindow(page, cover)

  // Escape is the browser's unlock gesture. Headless engines deliver it to the page instead of
  // ending the lock, so exit the same way the browser does when Escape does not reach it.
  await page.keyboard.press('Escape')
  if (await canvasLocked(page)) await page.evaluate(() => document.exitPointerLock())
  await expect.poll(() => screen(page)).toContain(PointerLockMarker.Unlocked)
  expect(await canvasLocked(page)).toBe(false)

  // A persistent lock re-arms only on a fresh click inside the surface.
  await page.mouse.click(center.x, center.y)
  await expect.poll(() => canvasLocked(page)).toBe(true)

  await releaseAndClose(page)
})

test('a pointer that leaves the surface while Pointer Lock is being acquired is not locked', async ({
  page,
  browserName,
}) => {
  test.skip(browserName === 'webkit', 'headless WebKit rejects requestPointerLock')
  const { center, box } = await launchGuest(page)
  // Hold lock requests until the test lets them through, so the pointer can leave first.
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
  await page.mouse.move(box.x + box.width + ORIGIN_INSET_PX, center.y)
  await expect.poll(() => screen(page)).toContain(PointerLockMarker.Left)
  // The browser may still grant the abandoned request; the page exits it without reporting.
  await page.evaluate(() => Reflect.apply(Reflect.get(window, 'releaseHeldLocks'), window, []))
  await expect.poll(() => canvasLocked(page)).toBe(false)
  expect(await screen(page)).not.toContain(PointerLockMarker.Locked)

  // Back inside, with requests no longer held, a click locks as usual.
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
