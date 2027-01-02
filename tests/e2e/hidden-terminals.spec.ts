import { expect, type Page } from '@playwright/test'
import { ShellMode } from '../../src/shell-mode'
import { command, submit } from './console'
import { FIRST_TERMINAL, openDesktop, openTerminalWindow, windowFrame } from './desktop'
import { PHONE } from './phone'
import { follower, mirrorReady, shellUrl, test } from './workspace'

const WINDOWS = 4
const ids = Array.from({ length: WINDOWS }, (_, i) => `terminal-${i + 1}`)
/** What a canvas without graphics memory measures. */
const RELEASED = '0x0'

/** Notes every canvas that gets a GPU context in the pages of this test. */
test.beforeEach(({ context }) =>
  context.addInitScript(() => {
    const canvases = new Set<HTMLCanvasElement>()
    const { getContext } = HTMLCanvasElement.prototype
    HTMLCanvasElement.prototype.getContext = function (
      this: HTMLCanvasElement,
      ...args: unknown[]
    ) {
      const made: unknown = Reflect.apply(getContext, this, args)
      if (made && (args[0] === 'webgl2' || args[0] === 'webgpu')) canvases.add(this)
      return made
    } as typeof getContext
    Reflect.set(globalThis, 'gpuCanvases', canvases)
  }),
)

/** Ghostty creates each GPU context on a detached, zero-sized canvas before mounting it. */
const gpuWindows = (page: Page) =>
  page.evaluate((released) => {
    const canvases = Reflect.get(globalThis, 'gpuCanvases') as ReadonlySet<HTMLCanvasElement>
    return Array.from(canvases, (canvas) => {
      if (!canvas.isConnected && !canvas.width && !canvas.height) return released
      return canvas.closest<HTMLElement>('.wos-win')?.dataset.windowId
    })
  }, RELEASED)

/** The size of each terminal's picture, by its window. */
const pictures = (page: Page) =>
  page.evaluate(() =>
    Object.fromEntries(
      Array.from(document.querySelectorAll<HTMLElement>('.wos-win[data-window-id]'), (frame) => {
        const { width, height } = frame.querySelector('canvas')!
        return [frame.dataset.windowId!, `${width}x${height}`]
      }),
    ),
  )

/** Only the windows `shown` have a picture. */
async function expectPictures(page: Page, shown: readonly string[]) {
  const drawn = async () =>
    Object.entries(await pictures(page)).flatMap(([id, size]) => (size === RELEASED ? [] : [id]))
  await expect.poll(drawn).toEqual(shown)
}

async function openExtras(page: Page, desktop: Awaited<ReturnType<typeof openDesktop>>) {
  for (let i = 1; i < WINDOWS; i++) await openTerminalWindow(page, desktop)
}

/** Notes every window that is on the screen without a picture when the browser paints. */
async function watchEmpty(page: Page) {
  const empty = await page.evaluateHandle(() => {
    const seen = new Set<string>()
    const look = () => {
      for (const canvas of document.querySelectorAll<HTMLCanvasElement>('.wos-win canvas')) {
        const frame = canvas.closest<HTMLElement>('.wos-win')!
        const text = frame.querySelector('.wos-terminal-text')
        if (canvas.width === 0 && !text && canvas.checkVisibility({ visibilityProperty: true }))
          seen.add(frame.dataset.windowId!)
      }
    }
    // A task queued by a frame callback runs after that frame is painted.
    const watch = () => {
      setTimeout(look)
      requestAnimationFrame(watch)
    }
    watch()
    return seen
  })
  return () => empty.evaluate((seen) => Array.from(seen))
}

/** Takes the GPU away from the terminal in `id`, and keeps its replacement waiting. */
const loseGpu = (page: Page, id: string) =>
  windowFrame(page, id)
    .locator('canvas')
    .evaluateHandle((canvas: HTMLCanvasElement) => {
      const context = canvas.getContext('webgl2')
      const extension = context?.getExtension('WEBGL_lose_context')
      if (!extension) return null
      const adapter = Promise.withResolvers<null>()
      Object.defineProperty(navigator, 'gpu', {
        configurable: true,
        value: { requestAdapter: () => adapter.promise },
      })
      extension.loseContext()
      return { noAdapter: () => adapter.resolve(null) }
    })

/** The colour near the bottom of a terminal, below its text. */
const colour = (page: Page, id: string) =>
  windowFrame(page, id)
    .locator('canvas')
    .evaluate((canvas: HTMLCanvasElement) => {
      if (canvas.width === 0) return ''
      const probe = new OffscreenCanvas(1, 1).getContext('2d')!
      probe.drawImage(canvas, canvas.width / 2, canvas.height * 0.8, 1, 1, 0, 0, 1, 1)
      return Array.from(probe.getImageData(0, 0, 1, 1).data.slice(0, 3)).join(' ')
    })

test('a covered window gives its picture up and shows what it missed at once', async ({ page }) => {
  const desktop = await openDesktop(page)
  const waits = "until [ -e go ]; do sleep 0.1; done; printf '\\e[48;2;0;0;200m\\e[2J'; touch gone"
  await submit(page, waits)
  const second = await openTerminalWindow(page, desktop)
  await page.keyboard.press('Alt+Shift+KeyM')
  await expectPictures(page, [second])
  await command(page, 'touch go; until [ -e gone ]; do sleep 0.1; done; echo seen', 'seen')

  const empty = await watchEmpty(page)
  await page.keyboard.press('Alt+Shift+KeyH')
  await expect(windowFrame(page, FIRST_TERMINAL)).toHaveCSS('opacity', '1')
  await expect.poll(() => colour(page, FIRST_TERMINAL)).toBe('0 0 200')
  await page.keyboard.press('Alt+Shift+KeyM')
  await expectPictures(page, [FIRST_TERMINAL])
  await page.keyboard.press('Alt+Shift+KeyL')
  await expectPictures(page, [second])
  expect(await empty()).toEqual([])
})

test('a covered terminal that closes never comes back into view', async ({ page }) => {
  const desktop = await openDesktop(page)
  await submit(page, 'until [ -e go ]; do sleep 0.1; done; exit')
  const second = await openTerminalWindow(page, desktop)
  await page.keyboard.press('Alt+Shift+KeyM')
  await expect(windowFrame(page, FIRST_TERMINAL)).toHaveCSS('opacity', '0')
  const seen = await page.evaluateHandle((front) => {
    const others = new Set<string>()
    const watch = () => {
      for (const frame of document.querySelectorAll<HTMLElement>('.wos-win'))
        if (frame.dataset.windowId !== front && getComputedStyle(frame).opacity !== '0')
          others.add(frame.className)
      requestAnimationFrame(watch)
    }
    watch()
    return others
  }, second)
  await submit(page, 'touch go')
  await expect(page.locator('.wos-win')).toHaveCount(1)
  expect(await seen.evaluate((others) => Array.from(others))).toEqual([])
})

test('a terminal that lost its GPU out of sight shows its text until it is drawn', async ({
  page,
}) => {
  const desktop = await openDesktop(page)
  await command(page, 'echo before', 'before')
  const second = await openTerminalWindow(page, desktop)
  await page.keyboard.press('Alt+Shift+KeyM')
  await expectPictures(page, [second])
  const lost = await loseGpu(page, FIRST_TERMINAL)
  test.skip(
    !(await lost.evaluate((gpu) => gpu !== null)),
    'This browser has no GPU context to lose',
  )

  const empty = await watchEmpty(page)
  await page.keyboard.press('Alt+Shift+KeyH')
  const text = windowFrame(page, FIRST_TERMINAL).locator('.wos-terminal-text')
  await expect(text).toContainText('before')
  await submit(page, 'echo during')
  await expect(text).toHaveText(/^during/m)
  await lost.evaluate((gpu) => gpu!.noAdapter())
  await expect(text).toHaveCount(0)
  await expect.poll(async () => (await pictures(page))[FIRST_TERMINAL]).not.toBe(RELEASED)
  expect(await empty()).toEqual([])
})

test.describe('on a phone', () => {
  test.use(PHONE)

  test('only the app in front has a picture, and the overview draws the others in time', async ({
    page,
  }) => {
    await openExtras(page, await openDesktop(page))
    await expectPictures(page, [ids.at(-1)!])
    const empty = await watchEmpty(page)
    await page.keyboard.press('Alt+Shift+KeyO')
    await expect(windowFrame(page, ids.at(-2)!)).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(windowFrame(page, ids.at(-2)!)).toBeHidden()
    expect(await empty()).toEqual([])
  })

  test('a window that opens out of sight starts no GPU until it shows', async ({ page }) => {
    const desktop = await openDesktop(page)
    const other = await follower(page, shellUrl('/', ShellMode.Desktop))
    await mirrorReady(other)
    const webgl = await other.evaluate(
      () => new OffscreenCanvas(1, 1).getContext('webgl2') !== null,
    )
    test.skip(!webgl, 'This browser has no GPU context to give')
    const front = other.locator('.wos-win:not([hidden])')
    // Replay can retire the prepared shell's canvas. Wait for its replacement to mount,
    // then keep the full allocation history so even a transient hidden GPU fails the test.
    await expect
      .poll(async () => (await gpuWindows(other)).filter((id) => id !== RELEASED))
      .toEqual([FIRST_TERMINAL])
    const initial = await gpuWindows(other)
    await openExtras(page, desktop)
    await expect(other.locator('.wos-win .wos-terminal-mount:not([inert])')).toHaveCount(WINDOWS)
    await expect(front).toHaveAttribute('data-window-id', FIRST_TERMINAL)
    await expectPictures(other, [FIRST_TERMINAL])
    expect(await gpuWindows(other)).toEqual(initial)

    await other.keyboard.press('Alt+Shift+KeyH')
    await expect(windowFrame(other, FIRST_TERMINAL)).toBeHidden()
    const next = await front.getAttribute('data-window-id')
    expect(next).toBeTruthy()
    await expect.poll(() => gpuWindows(other)).toEqual(initial.concat(next!))
  })
})
