import { expect, test, type Page } from '@playwright/test'
import { LayoutConst } from '../../src/wm'
import { typeLikeAMac } from '../mac-keyboard'

const strip = (page: Page) => page.locator('.wos-wm-scrolling')
const focused = (page: Page) => page.locator('.wos-win.is-focused')
const offset = (page: Page) => strip(page).evaluate((el) => el.scrollLeft)

type StripWindow = Window & { stoppedAt?: number }

/** Notes where the strip last came to a stop. It can be within a pixel of a column before that. */
const noteStops = (page: Page) =>
  page.addInitScript(() => {
    const note = ({ target }: Event) => {
      if (!(target instanceof Element) || !target.matches('.wos-wm-scrolling')) return
      const view: StripWindow = window
      view.stoppedAt = target.scrollLeft
    }
    document.addEventListener('scrollend', note, true)
  })

const stopped = (page: Page) =>
  strip(page).evaluate((el) => (window as StripWindow).stoppedAt === el.scrollLeft)

async function openStrip(page: Page) {
  await typeLikeAMac(page.context())
  await noteStops(page)
  await page.goto('/')
  await expect(page.getByRole('textbox', { name: 'Terminal input' })).toBeVisible()
  const bar = page.getByRole('navigation', { name: 'Taskbar' })
  for (const name of ['Files', 'Editor', 'Settings']) {
    await bar.getByRole('button', { name, exact: true }).click()
  }
  await bar.getByRole('button', { name: 'Command bar' }).click()
  await page.getByRole('combobox', { name: 'Search commands' }).fill('Scrolling')
  await page.getByRole('option', { name: 'Scrolling', exact: true }).click()
  await expect(strip(page).locator('.wos-win')).toHaveCount(4)
  await expect(focused(page)).toHaveAttribute('data-app-id', 'Settings')
  await expect.poll(() => offset(page)).toBeGreaterThan(0)
}

/** The active frame, the keyboard recipient and the centered column must be the same app. */
async function centered(page: Page, app: string) {
  const frame = focused(page)
  await expect(frame).toHaveAttribute('data-app-id', app)
  await expect.poll(() => frame.evaluate((el) => el.contains(document.activeElement))).toBe(true)
  await expect
    .poll(() =>
      frame.evaluate((el) => {
        const { left, right } = el.getBoundingClientRect()
        return Math.abs((left + right - innerWidth) / 2)
      }),
    )
    .toBeLessThan(1)
  await expect.poll(() => stopped(page)).toBe(true)
  return offset(page)
}

test.use({ viewport: { width: 1280, height: 480 } })

test('sideways wheel gestures settle on the same desktop columns as keyboard focus', async ({
  page,
}) => {
  await openStrip(page)
  const end = await offset(page)
  const panel = page.locator('.settings-panel')
  await panel.hover()
  await page.mouse.wheel(0, 120)
  await expect.poll(() => panel.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  expect(await offset(page)).toBe(end)

  // The panel contains overscroll. A sideways swipe still reaches the strip.
  await page.mouse.wheel(-430, 0)
  const editor = await centered(page, 'Editor')
  await page.mouse.wheel(-100, 0)
  const files = await centered(page, 'Files')
  expect(files).toBeLessThan(editor)
  await page.keyboard.press('Alt+Shift+KeyL')
  expect(await centered(page, 'Editor')).toBe(editor)
  await page.keyboard.press('Alt+Shift+Equal')
  await expect.poll(() => offset(page)).toBeGreaterThan(editor)
  const wider = await centered(page, 'Editor')

  await page.mouse.wheel(-2500, 0)
  await expect(focused(page)).toHaveAttribute('data-app-id', 'Terminal')
  await expect.poll(() => offset(page)).toBe(0)
  await expect(page.getByRole('textbox', { name: 'Terminal input' })).toBeFocused()
  // Ghostty also handles horizontal wheel events. The strip gets first refusal.
  await focused(page).locator('.wos-win-body').hover()
  await page.mouse.wheel(90, 0)
  expect(await centered(page, 'Files')).toBe(files)
  await page.mouse.wheel(120, 0)
  expect(await centered(page, 'Editor')).toBe(wider)
  expect(await page.evaluate(() => [scrollX, scrollY])).toEqual([0, 0])
})

test('native pans and wheel strokes settle with motion enabled', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await openStrip(page)
  await page.keyboard.press('Alt+Shift+KeyH')
  const editor = await centered(page, 'Editor')
  await page.keyboard.press('Alt+Shift+KeyH')
  const files = await centered(page, 'Files')
  await strip(page).evaluate((el, left) => el.scrollTo({ left, behavior: 'instant' }), editor - 80)
  expect(await centered(page, 'Editor')).toBe(editor)
  // A hover retry can scroll the title to the right edge and select Files before the wheel.
  await focused(page).locator('.wos-win-bar').hover({ scroll: 'none' })
  expect(await offset(page)).toBe(editor)
  await page.mouse.wheel(0, -120)
  expect(await centered(page, 'Files')).toBe(files)
  await page.keyboard.press('Alt+Shift+KeyL')
  expect(await centered(page, 'Editor')).toBe(editor)
})

const Scroll = {
  /** What a screen reader does as it reads on: it brings the window into view, wherever focus is. */
  Reveal: 'reveal',
  /** The command bar opens before the browser tells of the scroll. */
  Covered: 'covered',
  Focus: 'focus',
} as const
type ScrollKind = (typeof Scroll)[keyof typeof Scroll]

const Moment = { OnTheWay: 'on the way', Arriving: 'arriving' } as const
type MomentKind = (typeof Moment)[keyof typeof Moment]

/** Scrolls to `app` in the next slide to Files: once all of Files is in view, or in the middle. */
function duringSlide(page: Page, moment: MomentKind, kind: ScrollKind, app: string) {
  return strip(page).evaluate(
    (el, { moment, kind, app, Scroll, Moment }) => {
      const frame = (id: string) => el.querySelector<HTMLElement>(`.wos-win[data-app-id="${id}"]`)!
      const start = el.scrollLeft
      const act = () => {
        const { left, right } = frame('Files').getBoundingClientRect()
        if (el.scrollLeft === start || left < 0 || right > innerWidth) return
        if (moment === Moment.Arriving && Math.abs(left + right - innerWidth) >= 2) return
        el.removeEventListener('scroll', act)
        el.dataset.met = 'true'
        if (kind === Scroll.Focus)
          return frame(app)
            .querySelector<HTMLElement>('.settings-panel button, .settings-panel input')!
            .focus()
        frame(app).scrollIntoView({ block: 'nearest', inline: 'nearest' })
        if (kind === Scroll.Covered)
          document.querySelector<HTMLElement>('nav [aria-label="Command bar"]')!.click()
      }
      delete el.dataset.met
      el.addEventListener('scroll', act)
    },
    { moment, kind, app, Scroll, Moment },
  )
}

async function slideFromEditorToFiles(page: Page) {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await openStrip(page)
  await expect.poll(() => stopped(page)).toBe(true)
  const end = await offset(page)
  await page.keyboard.press('Alt+Shift+KeyH')
  await centered(page, 'Editor')
  return {
    end,
    slide: async () => {
      await page.keyboard.press('Alt+Shift+KeyH')
      await expect(strip(page)).toHaveAttribute('data-met', 'true')
    },
  }
}

/** The last column cannot come to the middle. It rests at the end of the strip. */
async function atEnd(page: Page, end: number) {
  await expect(focused(page)).toHaveAttribute('data-app-id', 'Settings')
  await expect.poll(() => offset(page)).toBe(end)
  await expect(focused(page)).toBeInViewport({ ratio: 0.99 })
}

for (const moment of Object.values(Moment)) {
  test(`bringing another window into view moves focus there with a slide ${moment}`, async ({
    page,
  }) => {
    const { end, slide } = await slideFromEditorToFiles(page)
    await duringSlide(page, moment, Scroll.Reveal, 'Settings')
    await slide()
    await atEnd(page, end)
  })
}

test('the second of two reveals in a row wins', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await openStrip(page)
  await expect.poll(() => stopped(page)).toBe(true)
  const end = await offset(page)
  const tasks = page.getByRole('navigation', { name: 'Taskbar' })
  await tasks.getByRole('button', { name: 'Terminal', exact: true }).click()
  await expect.poll(() => offset(page)).toBe(0)
  await expect.poll(() => stopped(page)).toBe(true)
  await strip(page).evaluate((el) => {
    const reveal = (app: string) =>
      el
        .querySelector(`.wos-win[data-app-id="${app}"]`)!
        .scrollIntoView({ block: 'nearest', inline: 'end' })
    const terminal = el.querySelector('.wos-win.is-focused')!
    // Focus moves as the strip settles on the first one. Its slide has just begun.
    const settling = new MutationObserver(() => {
      if (terminal.classList.contains('is-focused')) return
      settling.disconnect()
      reveal('Settings')
    })
    settling.observe(terminal, { attributeFilter: ['class'] })
    reveal('Editor')
  })
  await atEnd(page, end)
})

test('a slide that a window stops by showing its own content still arrives', async ({ page }) => {
  const { slide } = await slideFromEditorToFiles(page)
  // It is in view already, so nothing moves. Chromium and WebKit end the slide there all the same.
  await duringSlide(page, Moment.OnTheWay, Scroll.Reveal, 'Files')
  await slide()
  await centered(page, 'Files')
})

test('closing the command bar shows the focused window, wherever the strip went', async ({
  page,
}) => {
  const { slide } = await slideFromEditorToFiles(page)
  await duringSlide(page, Moment.OnTheWay, Scroll.Covered, 'Settings')
  await slide()
  await expect(page.getByRole('combobox', { name: 'Search commands' })).toBeFocused()
  // The strip has gone to Settings, and nothing moves it behind the command bar.
  await expect(page.locator('.wos-win[data-app-id="Settings"]')).toBeInViewport({ ratio: 0.9 })
  await expect.poll(() => stopped(page)).toBe(true)
  await page.keyboard.press('Escape')
  await centered(page, 'Files')
  await expect(focused(page)).toBeInViewport({ ratio: 0.99 })
})

test('focus that moves during a slide turns it around', async ({ page }) => {
  const { end, slide } = await slideFromEditorToFiles(page)
  await duringSlide(page, Moment.OnTheWay, Scroll.Focus, 'Settings')
  await slide()
  await atEnd(page, end)
})

test('hidden columns do not extend a one-window workspace’s native pan range', async ({ page }) => {
  await openStrip(page)
  const left = await offset(page)
  const grid = strip(page).locator('.wos-terminal-window .wos-win-body').first()
  const size = () => grid.evaluate((el) => [el.clientWidth, el.clientHeight])
  const original = await size()
  await page.getByRole('button', { name: 'Desktop 2', exact: true }).click()
  const tasks = page.getByRole('navigation', { name: 'Taskbar' })
  await tasks.getByRole('button', { name: 'Terminal', exact: true }).click({ modifiers: ['Shift'] })
  await expect(focused(page)).toHaveAttribute('data-app-id', 'Terminal')
  await expect(strip(page).locator('.wos-win:visible')).toHaveCount(1)
  await expect.poll(() => offset(page)).toBe(0)
  // A hidden column still needs its terminal grid dimensions, but cannot extend a native pan.
  const panRange = await strip(page).evaluate((el) => {
    const overflow = getComputedStyle(el).overflowX
    if (overflow === 'hidden' || overflow === 'clip') return 0
    return el.scrollWidth - el.clientWidth
  })
  expect(panRange).toBe(0)
  await expect(strip(page)).toHaveCSS('overflow-x', 'hidden')
  await expect(grid).toBeHidden()
  expect(await size()).toEqual(original)
  await page.getByRole('button', { name: 'Desktop 1', exact: true }).click()
  await expect(strip(page)).toHaveCSS('overflow-x', 'auto')
  await expect.poll(() => offset(page)).toBe(left)
  await expect(focused(page)).toHaveAttribute('data-app-id', 'Settings')
})

/** Two default columns use the full work area, leaving just their gap to pan across. */
async function expectShortStrip(page: Page) {
  const layer = strip(page)
  await expect(layer.locator('.wos-win:visible')).toHaveCount(2)
  await expect(layer).toHaveCSS('overflow-x', 'auto')
  const range = await layer.evaluate((el) => {
    el.scrollTo({ left: el.scrollWidth, behavior: 'instant' })
    return { maximum: el.scrollWidth - el.clientWidth, reached: el.scrollLeft }
  })
  expect(range).toEqual({ maximum: LayoutConst.DesktopGapPx, reached: LayoutConst.DesktopGapPx })
}

test('a four-column desktop cannot stretch the native range of a two-column desktop', async ({
  page,
}) => {
  await openStrip(page)
  const tasks = page.getByRole('navigation', { name: 'Taskbar' })
  const terminal = tasks.getByRole('button', { name: 'Terminal', exact: true })
  await terminal.click()
  await expect.poll(() => offset(page)).toBe(0)
  const longRange = await strip(page).evaluate((el) => el.scrollWidth - el.clientWidth)
  expect(longRange).toBeGreaterThan(LayoutConst.DesktopGapPx)
  await page.getByRole('button', { name: 'Desktop 2', exact: true }).click()
  await terminal.click({ modifiers: ['Shift'] })
  await expect(strip(page).locator('.wos-win:visible')).toHaveCount(1)
  await terminal.click({ modifiers: ['Shift'] })
  await expectShortStrip(page)
  await page.getByRole('button', { name: 'Desktop 1', exact: true }).click()
  await expect.poll(() => offset(page)).toBe(0)
  await expect
    .poll(() => strip(page).evaluate((el) => el.scrollWidth - el.clientWidth))
    .toBe(longRange)
})

test('minimized columns cannot stretch a shorter strip that still pans', async ({ page }) => {
  await openStrip(page)
  const tasks = page.getByRole('navigation', { name: 'Taskbar' })
  await tasks.getByRole('button', { name: 'Terminal', exact: true }).click()
  await expect.poll(() => offset(page)).toBe(0)
  // Activate without first bringing the offscreen buttons into the viewport.
  for (const app of ['Settings', 'Editor']) {
    const column = strip(page).locator(`[data-app-id="${app}"]`)
    await column.getByRole('button', { name: 'Minimize' }).dispatchEvent('click')
    await expect(column).toBeHidden()
  }
  await expectShortStrip(page)
})

test('the workspace preview keeps the last visible columns when another desktop takes over', async ({
  page,
}) => {
  await openStrip(page)
  const overview = page.getByRole('button', { name: 'All workspaces' })
  const first = page.getByRole('button', { name: 'Open Desktop 1' })
  const expectLastColumns = async () => {
    await expect(first.getByText('Editor', { exact: true })).toBeInViewport({ ratio: 0.9 })
    await expect(first.getByText('Settings', { exact: true })).toBeInViewport({ ratio: 0.9 })
    await expect(first.getByText('Terminal', { exact: true })).not.toBeInViewport()
  }
  await overview.click()
  await expectLastColumns()
  await page.getByRole('button', { name: 'Open Desktop 2' }).click()
  await expect.poll(() => offset(page)).toBe(0)
  await overview.click()
  await expectLastColumns()
  await first.click()
  await expect(focused(page)).toHaveAttribute('data-app-id', 'Settings')
  await expect(focused(page)).toBeInViewport({ ratio: 0.9 })
})

test('maximizing and minimizing columns lock only strips that cannot pan', async ({ page }) => {
  await openStrip(page)
  const left = await offset(page)
  await focused(page).getByRole('button', { name: 'Maximize' }).click()
  await expect(strip(page)).toHaveCSS('overflow-x', 'hidden')
  expect(await offset(page)).toBe(left)
  await focused(page).getByRole('button', { name: 'Restore' }).click()
  await expect(strip(page)).toHaveCSS('overflow-x', 'auto')
  for (const app of ['Settings', 'Editor', 'Files']) {
    await expect(focused(page)).toHaveAttribute('data-app-id', app)
    await focused(page).getByRole('button', { name: 'Minimize' }).click()
  }
  await expect(focused(page)).toHaveAttribute('data-app-id', 'Terminal')
  await expect(strip(page)).toHaveCSS('overflow-x', 'hidden')
  await expect.poll(() => offset(page)).toBe(0)
})
