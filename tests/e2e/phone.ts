import { expect, type Locator, type Page } from '@playwright/test'
import { loadDesktopModule, windowFrame } from './desktop'
import { task } from './desktop-controls'

/** A phone's screen: touch, and narrow enough to show one app at a time. */
export const PHONE = { hasTouch: true, viewport: { width: 390, height: 844 } }

export interface Point {
  readonly x: number
  readonly y: number
}

export interface DragPlan {
  readonly to: Point
  /** Moves after the press, each `stepMs` apart. */
  readonly steps: number
  readonly stepMs: number
  /** How long the finger rests before it lifts (a rest leaves no velocity). */
  readonly holdMs: number
  /** Leaves the finger down; `liftTouch` or `cancelTouch` ends the drag. */
  readonly stayDown?: boolean
  /** Where the finger lifts, when its last travel comes only with the release. */
  readonly liftAt?: Point
  /** Presses again here as soon as the finger lifts, catching the strip on its way. */
  readonly catchAt?: Point
}

export const SLOW: Omit<DragPlan, 'to'> = { steps: 12, stepMs: 16, holdMs: 200 }
export const FLICK: Omit<DragPlan, 'to'> = { steps: 4, stepMs: 16, holdMs: 0 }

const TouchEnd = { Lift: 'pointerup', Cancel: 'pointercancel' } as const
/** Synthetic touches share one pointer, so a later call can end a drag left down. */
const POINTER_ID = 41

/** Presses this close to a side edge belong to the browser's back swipe. */
const EDGE_GUARD_PX = 20
export const WIDTH = 390

export const handle = (page: Page) => page.locator('.wos-home-handle')
export const glass = (page: Page) => page.locator('.wos-overview')
export const card = (page: Page, id: string) => glass(page).locator(`[data-card-id="${id}"]`)
export const keys = (page: Page) => page.getByRole('group', { name: 'Terminal keys' })
export const appPill = (page: Page) => task(page, 'App overview')

export async function centre(locator: Locator): Promise<Point> {
  const box = (await locator.boundingBox())!
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

/** Polling cadence for settled springs and picker cards; avoids Playwright's 1 s backoff. */
const MOTION_POLL_INTERVALS = [100]
const LAYOUT_POLL_INTERVALS = [50, 100]

/** The box once two samples apart agree: the strip's springs have come to rest. */
export async function restingBox(locator: Locator) {
  let last = ''
  await expect
    .poll(
      async () => {
        const box = JSON.stringify(await locator.boundingBox())
        const resting = box === last
        last = box
        return resting
      },
      { intervals: MOTION_POLL_INTERVALS },
    )
    .toBe(true)
  return (await locator.boundingBox())!
}

/**
 * The middle of the part of a card that a finger can reach: what peeks in beside the centred card
 * and is not under another one.
 */
export async function visiblePart(locator: Locator): Promise<Point> {
  const box = await restingBox(locator)
  const y = box.y + box.height / 2
  const left = Math.ceil(Math.max(box.x, EDGE_GUARD_PX))
  const right = Math.floor(Math.min(box.x + box.width, WIDTH - EDGE_GUARD_PX))
  const reached = await locator.evaluate(
    (el, { left, right, y }) => {
      const xs = Array.from({ length: Math.max(0, right - left) }, (_, i) => left + i)
      return xs.filter((x) => document.elementFromPoint(x, y) === el)
    },
    { left, right, y },
  )
  expect(reached.length).toBeGreaterThan(0)
  return { x: (reached[0]! + reached.at(-1)!) / 2, y }
}

/** Layout rounds the stage to whole pixels. */
export function expectNear(actual: number, expected: number): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1)
}

/**
 * Drags a touch pointer from `from` on `selector`, as a finger does: Playwright's touchscreen
 * only taps, so the pointer events are dispatched in the page, with real time between moves.
 */
export async function drag(
  page: Page,
  selector: string,
  from: Point,
  plan: DragPlan,
): Promise<void> {
  await page.evaluate(
    async ({ selector, from, plan, pointerId }) => {
      const target = document.querySelector(selector)!
      const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
      const send = (type: string, at: { x: number; y: number }) =>
        target.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            composed: true,
            pointerId,
            pointerType: 'touch',
            isPrimary: true,
            button: type === 'pointermove' ? -1 : 0,
            buttons: type === 'pointerup' ? 0 : 1,
            clientX: at.x,
            clientY: at.y,
          }),
        )
      send('pointerdown', from)
      for (let i = 1; i <= plan.steps; i++) {
        await wait(plan.stepMs)
        const t = i / plan.steps
        send('pointermove', {
          x: from.x + (plan.to.x - from.x) * t,
          y: from.y + (plan.to.y - from.y) * t,
        })
      }
      await wait(plan.holdMs)
      if (!plan.stayDown) send('pointerup', plan.liftAt ?? plan.to)
      if (plan.catchAt) send('pointerdown', plan.catchAt)
    },
    { selector, from, plan, pointerId: POINTER_ID },
  )
}

/** Ends a drag left down at `at`; `focus` moves keyboard focus there in the same task. */
async function endTouch(page: Page, type: string, at: Point, focus?: string): Promise<void> {
  await page.evaluate(
    ({ type, at, focus, pointerId }) => {
      const init = { pointerId, pointerType: 'touch', isPrimary: true, bubbles: true }
      document.body.dispatchEvent(new PointerEvent(type, { ...init, clientX: at.x, clientY: at.y }))
      if (focus) document.querySelector<HTMLElement>(focus)!.focus()
    },
    { type, at, focus, pointerId: POINTER_ID },
  )
}

export const liftTouch = (page: Page, at: Point, focus?: string) =>
  endTouch(page, TouchEnd.Lift, at, focus)

export const cancelTouch = (page: Page, at: Point) => endTouch(page, TouchEnd.Cancel, at)

/** The window whose card is held, or still landing. */
export const heldWindow = (page: Page) => page.locator('.wos-win[data-wm-raised]')

/** Presses card `id` at `at` until it is picked up; `moveTouch` carries it. */
export async function pickUpCard(page: Page, id: string, at: Point): Promise<void> {
  const selector = `.wos-overview [data-card-id="${id}"]`
  await drag(page, selector, at, { to: at, steps: 0, stepMs: 0, holdMs: 0, stayDown: true })
  await expect(heldWindow(page)).toHaveAttribute('data-window-id', id)
}

/** Hides every card but the held one: its window, its border and its title. */
const ALONE = `
  .wos-win:not([data-wm-raised]),
  .wos-card:not([data-wm-raised]),
  .wos-card-title:not([data-wm-raised]) { visibility: hidden !important }
`

/**
 * The share of the pixels that the title and the light edge of held card `id` paint, each alone on
 * the screen, that still show with the other cards there.
 */
export async function heldInk(page: Page, id: string): Promise<{ title: number; border: number }> {
  const held = (await card(page, id).boundingBox())!
  const shot = async () => (await page.screenshot({ scale: 'css' })).toString('base64')
  const drawn = await shot()
  const style = await page.addStyleTag({ content: ALONE })
  const alone = await shot()
  await style.evaluate((el) => (el as HTMLElement).remove())
  return page.evaluate(
    async ({ drawn, alone, held }) => {
      const read = async (data: string) => {
        const img = new Image()
        img.src = `data:image/png;base64,${data}`
        await img.decode()
        const canvas = new OffscreenCanvas(img.width, img.height)
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(img, 0, 0)
        return ctx.getImageData(0, 0, img.width, img.height)
      }
      const [now, only] = [await read(drawn), await read(alone)]
      const ink = ({ data, width }: ImageData, x: number, y: number) => {
        const at = 4 * (y * width + x)
        return Math.min(data[at]!, data[at + 2]!)
      }
      // Text alone on the screen is smoothed differently, which moves light to the pixel beside.
      const around = [-1, 0, 1].flatMap((dx) => [-1, 0, 1].map((dy) => [dx, dy] as const))
      const shows = (x: number, y: number, full: number) =>
        around.some(([dx, dy]) => ink(now, x + dx, y + dy) > full / 2)
      const share = (top: number, bottom: number) => {
        let painted = 0
        let shown = 0
        for (let y = Math.max(0, Math.floor(top)); y < Math.min(bottom, only.height); y++) {
          for (let x = 0; x < only.width; x++) {
            const full = ink(only, x, y)
            const inside = x > held.x && x < held.x + held.width && y > held.y
            if (full < 60 || (inside && y < held.y + held.height)) continue
            painted++
            if (shows(x, y, full)) shown++
          }
        }
        return painted < 40 ? Number.NaN : shown / painted
      }
      const { y, height } = held
      return { title: share(y - 30, y - 6), border: share(y - 6, y + height + 6) }
    },
    { drawn, alone, held },
  )
}

/**
 * Watches `frames` frames for anything in the picker that is over the title of card `id`, or over
 * its edges, which its border is painted with.
 */
export async function coversOf(page: Page, id: string, frames: number): Promise<string[]> {
  return page.evaluate(
    async ({ id, frames }) => {
      const style = document.createElement('style')
      style.textContent = '.wos-card-title { pointer-events: auto !important }'
      document.head.append(style)
      const button = document.querySelector(`.wos-overview [data-card-id="${id}"]`)!
      const covers = new Set<string>()
      const look = (el: Element, x: number, y: number) => {
        const top = document.elementFromPoint(x, y)
        if (top && !el.contains(top)) covers.add(`${top.className} over ${el.className}`)
      }
      for (let i = 0; i < frames; i++) {
        await new Promise(requestAnimationFrame)
        const title = button.previousElementSibling!
        const text = title.getBoundingClientRect()
        const box = button.getBoundingClientRect()
        // Clear of the corners, which are rounded.
        for (const share of [0.15, 0.3, 0.5, 0.7, 0.85]) {
          const x = box.x + box.width * share
          look(title, text.x + text.width * share, text.y + text.height / 2)
          look(button, x, box.y + 1)
          look(button, x, box.bottom - 1)
        }
      }
      style.remove()
      return Array.from(covers)
    },
    { id, frames },
  )
}

/** Moves a finger left down from `from` to `to`, one move per frame. */
export async function moveTouch(page: Page, from: Point, to: Point, steps = 10): Promise<void> {
  await page.evaluate(
    async ({ from, to, steps, pointerId }) => {
      const init = { pointerId, pointerType: 'touch', isPrimary: true, bubbles: true, buttons: 1 }
      for (let i = 1; i <= steps; i++) {
        await new Promise(requestAnimationFrame)
        const clientX = from.x + ((to.x - from.x) * i) / steps
        const clientY = from.y + ((to.y - from.y) * i) / steps
        const move = new PointerEvent('pointermove', { ...init, button: -1, clientX, clientY })
        document.body.dispatchEvent(move)
      }
    },
    { from, to, steps, pointerId: POINTER_ID },
  )
}

/** The overview's window cards in document order, which is the order focus moves in. */
export const cardOrder = (page: Page) =>
  glass(page)
    .locator('[data-card-id]')
    .evaluateAll((cards) => cards.map((el) => (el as HTMLElement).dataset.cardId!))

export async function swipeHandle(page: Page, dx: number, dy: number): Promise<void> {
  const from = await centre(handle(page))
  await drag(page, '.wos-home-handle', from, { ...SLOW, to: { x: from.x + dx, y: from.y + dy } })
}

export async function snapshot(page: Page) {
  const desktop = await loadDesktopModule(page)
  return desktop.evaluate((d) => d.desktopSnapshot())
}

export async function openOverview(page: Page): Promise<void> {
  await page.keyboard.press('Alt+Shift+O')
  await expect.poll(async () => (await snapshot(page)).overviewOpen).toBe(true)
}

/** Opens terminals `first` to `last`, each in front of the one before it. */
export async function openTerminals(page: Page, last: number, first = 2): Promise<void> {
  for (let next = first; next <= last; next++) {
    await page.keyboard.press('Alt+Shift+Enter')
    await expect.poll(async () => (await snapshot(page)).focusedId).toBe(`terminal-${next}`)
  }
}

export async function expectCentred(locator: Locator, width = WIDTH): Promise<void> {
  await expect
    .poll(async () => Math.round((await centre(locator)).x), { intervals: LAYOUT_POLL_INTERVALS })
    .toBe(Math.round(width / 2))
}

/** The ids of the first `count` terminals, in the order they open. */
export const terminals = (count: number) =>
  Array.from({ length: count }, (_, i) => `terminal-${i + 1}`)

/** Opens the picker and pans it to card `id`, where it comes to rest. */
export async function openOn(page: Page, id: string): Promise<void> {
  await openOverview(page)
  await card(page, id).focus()
  await expectCentred(card(page, id))
  await restingBox(card(page, id))
}

/** The picker is closed and window `id` is the app on screen. */
export async function expectFront(page: Page, id: string): Promise<void> {
  await expect(glass(page)).toBeHidden()
  await expect
    .poll(async () => (await snapshot(page)).focusedId, { intervals: LAYOUT_POLL_INTERVALS })
    .toBe(id)
  await expect(windowFrame(page, id)).toBeVisible()
  await expect
    .poll(async () => (await windowFrame(page, id).boundingBox())!.x, {
      intervals: LAYOUT_POLL_INTERVALS,
    })
    .toBe(0)
}
