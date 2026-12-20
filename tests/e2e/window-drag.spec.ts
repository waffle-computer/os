import { expect, type Page } from '@playwright/test'
import { LayoutConst, LayoutMode, type WindowRect } from '../../src/wm'
import { rendered, screen } from './console'
import {
  announcement,
  expectRect,
  FIRST_TERMINAL,
  focusWindow,
  openDesktop,
  openTerminalWindow,
  rectOf,
  setLayout,
  windowFrame,
} from './desktop'
import { expectNoDrag, GRIP, held, hint, outline, take } from './drag'
import { openTerminals, snapshot } from './phone'
import { touchConsumer } from './prompt-consumer'
import { openClient } from './resizable-window'
import { RESIZABLE_CLIENT_SIZE } from './wayland-resizable'
import { test } from './workspace'

const strip = (page: Page) => page.locator('.wos-wm')

/**
 * How far the strip is scrolled, and how far it goes. A held window that hangs past the end also
 * counts in `scrollWidth`, so the end is that of the columns.
 */
function scroll(page: Page) {
  return strip(page).evaluate((el) => ({
    left: Math.round(el.scrollLeft),
    last: el.querySelector<HTMLElement>('.wos-wm-strip')!.offsetWidth - el.clientWidth,
  }))
}

async function expectInView(page: Page, id: string): Promise<void> {
  const { width } = page.viewportSize()!
  await expect
    .poll(async () => {
      const rect = await rectOf(page, id)
      return rect.x >= 0 && rect.x + rect.width <= width
    })
    .toBe(true)
}

test('Scrolling: a column goes from one end of eight to the other', async ({ page }) => {
  const desktop = await openDesktop(page)
  await openTerminals(page, 8)
  await setLayout(page, desktop, LayoutMode.Scrolling)
  const before = (await snapshot(page)).windowIds
  expect(before).toHaveLength(8)
  await expect.poll(async () => (await scroll(page)).left).toBeGreaterThan(0)
  // The last one is in front; `Alt+Shift+L` goes past it to the first.
  await page.keyboard.press('Alt+Shift+KeyL')
  await expect.poll(async () => (await snapshot(page)).focusedId).toBe(FIRST_TERMINAL)
  await expect.poll(async () => (await scroll(page)).left).toBe(0)
  const size = await rectOf(page, FIRST_TERMINAL)

  const from = await take(page, FIRST_TERMINAL)
  await expect(outline(page)).toBeVisible()
  // It shrinks, and nothing else has moved.
  await expect
    .poll(async () => (await held(page).boundingBox())!.width)
    .toBeLessThan(size.width * 0.7)
  expect((await snapshot(page)).windowIds).toEqual(before)
  const { width } = page.viewportSize()!
  await page.mouse.move(width - 4, from.y + 200, { steps: 8 })
  await expect
    .poll(async () => {
      const { left, last } = await scroll(page)
      return last - left
    })
    .toBe(0)
  await expect(hint(page)).toBeVisible()
  await page.mouse.up()

  await expect
    .poll(async () => (await snapshot(page)).windowIds)
    .toEqual(before.slice(1).concat(FIRST_TERMINAL))
  await expect(announcement(page)).toHaveText(/, 8 of 8$/)
  await expectNoDrag(page)
  await expectInView(page, FIRST_TERMINAL)
  const after = await rectOf(page, FIRST_TERMINAL)
  expect(after).toMatchObject({ width: size.width, height: size.height })
  // It still takes keys.
  await page.keyboard.type('echo moved')
  await expect.poll(() => screen(page)).toMatch(/ \$ echo moved$/)
})

test('Escape puts a window back, and the app below gets no key', async ({ page }) => {
  const desktop = await openDesktop(page)
  const second = await openTerminalWindow(page, desktop)
  for (const layout of [LayoutMode.Scrolling, LayoutMode.Tiling, LayoutMode.Floating]) {
    await setLayout(page, desktop, layout)
    const start = await rectOf(page, second)
    const from = await take(page, second, -20)
    await page.mouse.move(30, from.y + 150, { steps: 6 })
    await page.keyboard.press('Escape')
    await expectNoDrag(page)
    await expectRect(page, second, start)
    // The button is still down: what the pointer does now is nobody's.
    await page.mouse.move(400, from.y + 60, { steps: 4 })
    await page.mouse.up()
    await expectRect(page, second, start)
    expect((await snapshot(page)).windowIds).toEqual([FIRST_TERMINAL, second])
    await expect(announcement(page)).toHaveText('')
  }
  await page.keyboard.type('true')
  await expect.poll(() => screen(page)).toMatch(/ \$ true$/)
})

test('a drag that the desktop ends is over, whatever the pointer does after it', async ({
  page,
}) => {
  const desktop = await openDesktop(page)
  await openTerminals(page, 4)
  const { width, height } = page.viewportSize()!
  const ends = [
    { from: LayoutMode.Floating, end: () => page.keyboard.press('Alt+Shift+Space') },
    { from: LayoutMode.Scrolling, end: () => page.keyboard.press('Alt+Shift+Space') },
    { from: LayoutMode.Tiling, end: () => page.keyboard.press('Alt+Shift+Space') },
    {
      from: LayoutMode.Scrolling,
      end: () => page.setViewportSize({ width, height: height - 60 }),
    },
  ]
  for (const { from, end } of ends) {
    await setLayout(page, desktop, from)
    const id = (await snapshot(page)).focusedId!
    const start = await take(page, id, -20)
    await page.mouse.move(width / 2, start.y + 150, { steps: 6 })
    await end()
    await expectNoDrag(page)
    const { windowIds } = await snapshot(page)
    const rests = async () => ({ rect: await rectOf(page, id), strip: await scroll(page) })
    const ended = await rests()
    // The left side is where a held window would scroll the strip.
    await page.mouse.move(4, start.y + 100, { steps: 6 })
    await page.evaluate(() => new Promise((done) => setTimeout(done, 300)))
    await page.mouse.up()
    await expectNoDrag(page)
    expect(await rests()).toEqual(ended)
    const transforms = await page
      .locator('.wos-win')
      .evaluateAll((all) => all.map((el) => (el as HTMLElement).style.transform))
    expect(transforms).toEqual(windowIds.map(() => ''))
    expect((await snapshot(page)).windowIds).toEqual(windowIds)
    await expect(announcement(page)).toHaveText('')
  }
})

test('an app hears no wheel while its window is dragged', async ({ page }) => {
  await openDesktop(page)
  const { x, y } = await rectOf(page, FIRST_TERMINAL)
  const inside = { x: x + 90, y: y + 120 }
  const heard = await page.evaluateHandle((id) => {
    const counts = { page: 0, app: 0 }
    window.addEventListener('wheel', () => counts.page++, { capture: true, passive: true })
    const app = document.querySelector(`.wos-win[data-window-id="${id}"] .wos-win-body`)!
    app.addEventListener('wheel', () => counts.app++, { capture: true, passive: true })
    return counts
  }, FIRST_TERMINAL)
  const counts = () => heard.jsonValue()

  await page.keyboard.down('Alt')
  await page.keyboard.down('Shift')
  await page.mouse.move(inside.x, inside.y)
  await page.mouse.down()
  await page.mouse.move(inside.x + 40, inside.y + 30, { steps: 4 })
  await expect(held(page)).toHaveAttribute('data-window-id', FIRST_TERMINAL)
  await page.mouse.wheel(0, 120)
  await expect.poll(async () => (await counts()).page).toBeGreaterThan(0)
  expect((await counts()).app).toBe(0)
  await page.mouse.up()
  await page.keyboard.up('Shift')
  await page.keyboard.up('Alt')
  await expectNoDrag(page)
  await page.mouse.wheel(0, 120)
  await expect.poll(async () => (await counts()).app).toBeGreaterThan(0)
})

test('Floating: a window follows the pointer, and stays where it is let go', async ({ page }) => {
  const desktop = await openDesktop(page)
  const second = await openTerminalWindow(page, desktop)
  const start = await rectOf(page, second)
  const other = await rectOf(page, FIRST_TERMINAL)
  const from = await take(page, second)
  await page.mouse.move(from.x - 70, from.y + 45, { steps: 6 })
  const moved = { ...start, x: start.x - 70, y: start.y + 45 }
  await expectRect(page, second, moved)
  await expect(outline(page)).toHaveCount(0)
  await page.mouse.up()
  await expectNoDrag(page)
  await expectRect(page, second, moved)
  await expectRect(page, FIRST_TERMINAL, other)
  await expect(announcement(page)).toHaveText(/ moved$/)
})

test('Floating: a Chromium buttonless move ahead of mouse release does not snap back', async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'CDP dispatches Chromium raw mouseMoved before mouseReleased',
  )
  await openDesktop(page)
  const id = FIRST_TERMINAL
  const start = await rectOf(page, id)
  const session = await page.context().newCDPSession(page)

  // Active pointer capture: rAF-aligned mouseMoved(buttons: 0) triggers lostpointercapture
  // immediately before rAF in the same BeginMainFrame, while mouseReleased arrives right after.
  const from = await take(page, id)
  const target = { x: from.x + 120, y: from.y + 40 }
  await page.mouse.move(target.x - 10, target.y, { steps: 4 })
  await session.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    button: 'none',
    buttons: 0,
    x: target.x - 4,
    y: target.y,
  })
  await session.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    button: 'left',
    buttons: 0,
    x: target.x,
    y: target.y,
    clickCount: 1,
  })
  await expectNoDrag(page)
  const landed = { ...start, x: start.x + 120, y: start.y + 40 }
  await expectRect(page, id, landed)

  // Quick single-move drag (pending capture discarded without lostpointercapture) and a
  // genuinely dropped mouseReleased both stay where dragged instead of snapping back.
  const quickFrom = { x: landed.x + GRIP.x, y: landed.y + GRIP.y }
  await page.mouse.move(quickFrom.x, quickFrom.y)
  await page.mouse.down()
  await page.mouse.move(quickFrom.x - 90, quickFrom.y - 30)
  await expect(held(page)).toHaveAttribute('data-window-id', id)
  await session.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    button: 'none',
    buttons: 0,
    x: quickFrom.x - 96,
    y: quickFrom.y - 30,
  })
  await expectNoDrag(page)
  await expectRect(page, id, { ...landed, x: landed.x - 90, y: landed.y - 30 })
})

test('a window that is picked up as it opens follows the pointer', async ({ page }) => {
  const desktop = await openDesktop(page)
  // Keep the opening animation running until the pointer has moved.
  await page.evaluate(() => {
    const { animate } = Element.prototype
    Element.prototype.animate = function (...args) {
      const animation = animate.apply(this, args)
      const slowMotion = 1e-6
      animation.playbackRate = slowMotion
      return animation
    }
  })
  const id = await openTerminalWindow(page, desktop)
  const frame = windowFrame(page, id)
  const before = (await frame.boundingBox())!
  expect(await frame.evaluate((el) => el.getAnimations().length)).toBeGreaterThan(0)
  await page.mouse.move(before.x + GRIP.x, before.y + GRIP.y)
  await page.mouse.down()
  await page.mouse.move(before.x + GRIP.x + 100, before.y + GRIP.y, { steps: 4 })
  await expect
    .poll(() => held(page).boundingBox())
    .toMatchObject({ x: expect.closeTo(before.x + 100, 0), y: expect.closeTo(before.y, 0) })
  await page.mouse.up()
})

test('Floating: a terminal under a dragged window shows as soon as it is uncovered', async ({
  page,
}) => {
  // There is no room for a cascade, so the third window opens right over the second.
  await page.setViewportSize({ width: 700, height: 530 })
  const desktop = await openDesktop(page)
  const second = await openTerminalWindow(page, desktop)
  const third = await openTerminalWindow(page, desktop)
  const covered = windowFrame(page, second).locator('canvas')
  await expect(covered).toBeHidden()

  await take(page, third, 80)
  await expect(covered).toBeVisible()
  await page.keyboard.press('Escape')
  await expectNoDrag(page)
  await expect(covered).toBeHidden()
  await page.mouse.up()

  await take(page, third, 80)
  await expect(covered).toBeVisible()
  await page.mouse.up()
  await expectNoDrag(page)
  await expect(covered).toBeVisible()
})

test('Alt+Shift drags a window from inside its app, which sees no press', async ({ page }) => {
  const desktop = await openDesktop(page)
  const client = await openClient(page)
  const own = {
    width: RESIZABLE_CLIENT_SIZE.width,
    height: RESIZABLE_CLIENT_SIZE.height + LayoutConst.TitleBarHeightPx,
  }
  await expectRect(page, client, own)
  const start = await rectOf(page, client)
  const inside = (rect: WindowRect) => ({ x: rect.x + 90, y: rect.y + 120 })

  const grab = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
    await page.keyboard.down('Alt')
    await page.keyboard.down('Shift')
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(to.x, to.y, { steps: 6 })
    await expect(held(page)).toHaveAttribute('data-window-id', client)
    await page.mouse.up()
    await page.keyboard.up('Shift')
    await page.keyboard.up('Alt')
    await expectNoDrag(page)
  }
  const from = inside(start)
  await grab(from, { x: from.x - 60, y: from.y + 30 })
  const moved = { ...start, x: start.x - 60, y: start.y + 30 }
  await expectRect(page, client, moved)

  // A press sizes this client to where the pointer is: the one above never got there.
  const area = (await windowFrame(page, client).locator('.wos-win-body').boundingBox())!
  await page.mouse.click(area.x + 240, area.y + 180)
  const picked = { width: 240, height: 180 + LayoutConst.TitleBarHeightPx }
  await expectRect(page, client, { x: moved.x, y: moved.y, ...picked })

  await setLayout(page, desktop, LayoutMode.Scrolling)
  await focusWindow(page, desktop, client)
  expect((await snapshot(page)).windowIds).toEqual([FIRST_TERMINAL, client])
  const column = await rectOf(page, client)
  const first = await rectOf(page, FIRST_TERMINAL)
  await grab(inside(column), { x: Math.max(4, first.x + 40), y: column.y + 160 })
  await expect.poll(async () => (await snapshot(page)).windowIds).toEqual([client, FIRST_TERMINAL])
  await expectRect(page, client, { width: column.width, height: column.height })

  await setLayout(page, desktop, LayoutMode.Tiling)
  const [tile, other] = [await rectOf(page, client), await rectOf(page, FIRST_TERMINAL)]
  await grab(inside(tile), { x: other.x + other.width / 2, y: other.y + other.height / 2 })
  await expectRect(page, client, other)
  await expectRect(page, FIRST_TERMINAL, tile)
})

test('an app hears nothing of an Alt+Shift press until every button is up', async ({ page }) => {
  const desktop = await openDesktop(page)
  const id = await openTerminalWindow(page, desktop)
  const { x, y } = await rectOf(page, id)
  await page.mouse.move(x + 90, y + 120)
  const heard = await windowFrame(page, id)
    .locator('.wos-win-body')
    .evaluateHandle((app) => {
      const events: string[] = []
      for (const type of ['pointerdown', 'pointermove', 'pointerup', 'mousedown', 'click']) {
        app.addEventListener(type, () => events.push(type), { capture: true })
      }
      return events
    })
  await page.keyboard.down('Alt')
  await page.keyboard.down('Shift')
  await page.mouse.down()
  await page.mouse.down({ button: 'right' })
  await page.mouse.up()
  await page.mouse.move(x + 100, y + 130, { steps: 3 })
  await page.mouse.up({ button: 'right' })
  await page.keyboard.up('Shift')
  await page.keyboard.up('Alt')
  expect(await heard.jsonValue()).toEqual([])
  await page.mouse.click(x + 110, y + 140)
  // A terminal cancels the press, so no mousedown comes of it.
  await expect
    .poll(() => heard.jsonValue())
    .toEqual(['pointermove', 'pointerdown', 'pointerup', 'click'])
})

/** What the apps hear of the mouse's buttons, and each menu that the browser wants to open. */
function watchButtons(page: Page) {
  return page.evaluateHandle(() => {
    const heard: string[] = []
    const menus: Event[] = []
    const hear = (event: Event) => {
      const { type, button, buttons } = event as PointerEvent
      if (button !== -1 || buttons !== 0) heard.push(`${type} ${button} ${buttons}`)
    }
    for (const app of document.querySelectorAll('.wos-win-body')) {
      for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
        app.addEventListener(type, hear, { capture: true })
      }
    }
    window.addEventListener('contextmenu', (event) => menus.push(event), { capture: true })
    return { heard, menus }
  })
}

for (const first of ['left', 'right'] as const) {
  test(`two buttons down: the ${first} one comes up first, and the left one drops`, async ({
    page,
  }) => {
    const desktop = await openDesktop(page)
    const second = await openTerminalWindow(page, desktop)
    const watched = await watchButtons(page)

    /** Drags the second window to `to` with the right button down for a part of the way. */
    const drag = async (to: { x: number; y: number }) => {
      await take(page, second)
      await page.mouse.move(to.x, to.y, { steps: 6 })
      await page.mouse.down({ button: 'right' })
      await page.mouse.up({ button: first })
      if (first === 'right') {
        await page.mouse.move(to.x + 30, to.y + 30)
        await page.mouse.move(to.x, to.y, { steps: 3 })
        await expect(held(page)).toHaveAttribute('data-window-id', second)
        await page.mouse.up()
      }
      await expectNoDrag(page)
      if (first === 'right') return
      await page.mouse.move(to.x + 30, to.y + 30, { steps: 3 })
      await page.mouse.up({ button: 'right' })
    }

    const start = await rectOf(page, second)
    await drag({ x: start.x + GRIP.x - 70, y: start.y + GRIP.y + 45 })
    await expectRect(page, second, { ...start, x: start.x - 70, y: start.y + 45 })
    await expect(announcement(page)).toHaveText(/ moved$/)

    await setLayout(page, desktop, LayoutMode.Tiling)
    const [tile, other] = [await rectOf(page, second), await rectOf(page, FIRST_TERMINAL)]
    await drag({ x: other.x + other.width / 2, y: other.y + other.height / 2 })
    await expectRect(page, second, other)
    await expectRect(page, FIRST_TERMINAL, tile)
    await expect(announcement(page)).toHaveText(/ swapped with /)

    const { heard, menus } = await watched.evaluate((seen) => ({
      heard: seen.heard,
      menus: seen.menus.map((event) => event.defaultPrevented),
    }))
    expect(heard).toEqual([])
    expect(menus).toEqual([true, true])
  })
}

async function switchDuringDrag(page: Page) {
  const client = await openClient(page)
  const keys = page.locator('[data-wos-touch]')
  await expect(keys).toBeHidden()
  const start = await rectOf(page, client)
  const terminal = await rectOf(page, FIRST_TERMINAL)
  const from = await take(page, client)

  // Switch while held so even a fast compositor delivers the row change during the drag.
  await page.keyboard.press('Alt+Shift+KeyL')
  await expect(keys).toBeVisible()
  await rendered(page)
  expect(await held(page).count()).toBe(1)
  const row = (await keys.boundingBox())!
  await page.mouse.move(from.x - 120, page.viewportSize()!.height - 1)
  await page.mouse.up()
  await expectNoDrag(page)
  const top = Math.round(row.y) - LayoutConst.TitleBarHeightPx
  await expectRect(page, client, { ...start, x: start.x - 120, y: top })
  expect((await snapshot(page)).focusedId).toBe(FIRST_TERMINAL)

  const next = await take(page, FIRST_TERMINAL)
  await page.keyboard.press('Alt+Shift+KeyL')
  await expect(keys).toBeHidden()
  await rendered(page)
  await page.mouse.move(next.x + 80, next.y + 40)
  await page.mouse.up()
  await expectNoDrag(page)
  await expectRect(page, FIRST_TERMINAL, {
    ...terminal,
    x: terminal.x + 80,
    y: terminal.y + 40,
  })
  expect((await snapshot(page)).focusedId).toBe(client)
}

test.describe('with custom mouse keys', () => {
  test.use({ hasTouch: false })

  test('a mouse drop survives a fractional shortcut row appearing and disappearing', async ({
    page,
  }) => {
    await touchConsumer(page)
    await openDesktop(page)
    // Half a pixel makes rounding the stage and the row independently add a pixel.
    await page.addStyleTag({ content: '[data-wos-touch] { padding-top: 0.5px }' })
    const row = page.getByRole('group', { name: 'Shortcuts' })
    expect((await row.boundingBox())!.height).toBe(52.5)
    await switchDuringDrag(page)
  })
})

test.describe('on a tablet', () => {
  test.use({ hasTouch: true })

  test('a mouse drop survives the shortcut row appearing and disappearing', async ({ page }) => {
    await openDesktop(page)
    await switchDuringDrag(page)
  })

  test('a hold on a title bar picks its window up', async ({ page }) => {
    const desktop = await openDesktop(page)
    const second = await openTerminalWindow(page, desktop)
    await setLayout(page, desktop, LayoutMode.Scrolling)
    const { x, y } = await rectOf(page, second)
    const from = { x: x + GRIP.x, y: y + GRIP.y }
    // Playwright's touchscreen only taps, so the finger's events are made in the page.
    const touch = (type: string, at: { x: number; y: number }) =>
      windowFrame(page, second)
        .locator('.wos-win-title')
        .dispatchEvent(type, {
          pointerId: 41,
          pointerType: 'touch',
          isPrimary: true,
          bubbles: true,
          cancelable: true,
          button: type === 'pointermove' ? -1 : 0,
          buttons: type === 'pointerup' ? 0 : 1,
          clientX: at.x,
          clientY: at.y,
        })
    await touch('pointerdown', from)
    await expect(held(page)).toHaveAttribute('data-window-id', second)
    await touch('pointermove', { x: 40, y: from.y + 60 })
    await expect(hint(page)).toBeVisible()
    await touch('pointerup', { x: 40, y: from.y + 60 })
    await expect
      .poll(async () => (await snapshot(page)).windowIds)
      .toEqual([second, FIRST_TERMINAL])
    await expectNoDrag(page)
    expect((await snapshot(page)).focusedId).toBe(second)
  })
})
