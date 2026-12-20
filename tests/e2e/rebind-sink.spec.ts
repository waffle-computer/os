import { expect, type Page } from '@playwright/test'
import { closeWaylandWindow, installBinary, sampleCanvasPixel, screen, submit } from './console'
import {
  expectNoWaylandLeaks,
  hasWorkerWebGpuAdapter,
  openDesktop,
  windowFrame,
  type DesktopModuleApi,
} from './desktop'
import { gpuGuest, SOFTWARE_WEBGPU_ARGS } from './gpu-guest'
import { HARDWARE_GPU_TAG } from './gpu-mode'
import { buildWaylandShmGuestWasm } from './wayland-client'
import { test, withPersistentContext, WorkspaceProfile } from './workspace'

const CANVAS_SELECTOR = '.wayland-window .wayland-canvas'
const MAIN_OUTPUT = 'main'
const SECOND_OUTPUT = 'desktop-2'
const SHM_RED: readonly [number, number, number] = [255, 32, 16]
const GPU_GREEN: readonly [number, number, number] = [0, 255, 0]
const CHANNEL_TOLERANCE = 6

type DesktopHandle = Awaited<ReturnType<typeof openDesktop>>

async function openSecondDesktop(main: Page): Promise<Page> {
  await main.getByRole('button', { name: 'Waffle OS', exact: true }).click()
  const [second] = await Promise.all([
    main.waitForEvent('popup'),
    main.getByRole('menuitem', { name: 'Open desktop' }).click(),
  ])
  await expect(second.getByRole('toolbar', { name: 'Desktop' })).toBeVisible()
  return second
}

async function sampleScreenshotCenter(
  page: Page,
  selector: string,
): Promise<[number, number, number, number] | null> {
  const box = await page.locator(selector).first().boundingBox()
  if (!box || box.width < 8 || box.height < 8) return null
  const png = (await page.screenshot({ clip: box })).toString('base64')
  return page.evaluate(async (encoded) => {
    const img = new Image()
    img.src = `data:image/png;base64,${encoded}`
    await img.decode()
    const ctx = new OffscreenCanvas(img.width, img.height).getContext('2d')!
    ctx.drawImage(img, 0, 0)
    const cx = Math.floor(img.width / 2)
    const cy = Math.floor(img.height / 2)
    const d = ctx.getImageData(cx, cy, 1, 1).data
    return [d[0]!, d[1]!, d[2]!, d[3]!] as [number, number, number, number]
  }, png)
}

function matchesRgb(
  actual: readonly [number, number, number, number] | null,
  expected: readonly [number, number, number],
): boolean {
  if (!actual || actual[3] < 250) return false
  return (
    Math.abs(actual[0] - expected[0]) <= CHANNEL_TOLERANCE &&
    Math.abs(actual[1] - expected[1]) <= CHANNEL_TOLERANCE &&
    Math.abs(actual[2] - expected[2]) <= CHANNEL_TOLERANCE
  )
}

async function expectWaylandColor(
  owner: Page,
  windowId: string,
  expectedSurface: string,
  expectedRgb: readonly [number, number, number],
  other?: Page,
): Promise<void> {
  if (other) await expect(other.locator(CANVAS_SELECTOR)).toHaveCount(0)
  await owner.bringToFront()
  const frame = windowFrame(owner, windowId)
  await expect(frame).toBeVisible()
  const canvas = frame.locator('.wayland-canvas')
  await expect(canvas).toHaveCount(1)
  await expect(canvas).toHaveAttribute('data-surface', expectedSurface)
  await expect
    .poll(() => sampleCanvasPixel(owner, CANVAS_SELECTOR, 32, 32))
    .toEqual([expectedRgb[0], expectedRgb[1], expectedRgb[2], 255])
  await expect
    .poll(async () => matchesRgb(await sampleScreenshotCenter(owner, CANVAS_SELECTOR), expectedRgb))
    .toBe(true)
}

async function moveWindow(
  desktop: DesktopHandle,
  windowId: string,
  outputId: string,
): Promise<void> {
  const moved = await desktop.evaluate(
    (api: DesktopModuleApi, args: { readonly id: string; readonly output: string }) =>
      api.moveWaylandWindow(args.id, args.output),
    { id: windowId, output: outputId },
  )
  expect(moved).toBe(true)
}

async function verifyCrossDesktopRoundTrip(
  page: Page,
  desktop: DesktopHandle,
  expectedRgb: readonly [number, number, number],
  expectedGpuBindings: number,
): Promise<void> {
  await expect(page.locator(CANVAS_SELECTOR)).toHaveCount(1)
  const windowId = (await page.locator('.wayland-window').first().getAttribute('data-window-id'))!
  const surfaceId = (await page.locator(CANVAS_SELECTOR).first().getAttribute('data-surface'))!
  expect(windowId).toMatch(/^wl-\d+$/)
  expect(surfaceId).toMatch(/^\d+$/)

  await expectWaylandColor(page, windowId, surfaceId, expectedRgb)
  expect(await desktop.evaluate((d) => d.desktopSnapshot().gpuBindings)).toBe(expectedGpuBindings)

  // Tag the initial canvas so we can verify returning to Main creates a fresh replacement sink.
  await page
    .locator(CANVAS_SELECTOR)
    .first()
    .evaluate((el) => {
      el.setAttribute('data-rebind-tag', 'initial-main')
    })

  // Move A -> B (zero new guest commits): Desktop B must render retained pixels on a fresh canvas.
  const second = await openSecondDesktop(page)
  await moveWindow(desktop, windowId, SECOND_OUTPUT)
  await expectWaylandColor(second, windowId, surfaceId, expectedRgb, page)
  expect(await second.locator(CANVAS_SELECTOR).first().getAttribute('data-rebind-tag')).toBeNull()
  expect(await desktop.evaluate((d) => d.desktopSnapshot().gpuBindings)).toBe(expectedGpuBindings)

  // Move B -> A (zero new guest commits): Main must render retained pixels on a fresh canvas.
  await moveWindow(desktop, windowId, MAIN_OUTPUT)
  await expectWaylandColor(page, windowId, surfaceId, expectedRgb, second)
  expect(await page.locator(CANVAS_SELECTOR).first().getAttribute('data-rebind-tag')).toBeNull()
  expect(await desktop.evaluate((d) => d.desktopSnapshot().gpuBindings)).toBe(expectedGpuBindings)

  // Move A -> B again, then abruptly close B -> automatic recovery back to Main with pixels intact.
  await moveWindow(desktop, windowId, SECOND_OUTPUT)
  await expectWaylandColor(second, windowId, surfaceId, expectedRgb, page)
  await second.close()
  await expectWaylandColor(page, windowId, surfaceId, expectedRgb)
  expect(await desktop.evaluate((d) => d.desktopSnapshot().gpuBindings)).toBe(expectedGpuBindings)
}

test('Wayland SHM window survives A -> B -> A and abrupt B.close() via DisplaySurface.rebindSink', async ({
  page,
}) => {
  test.setTimeout(180_000)
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  const desktop = await openDesktop(page)

  await installBinary(page, '/home/user/shm-rebind', await buildWaylandShmGuestWasm())
  await submit(page, './shm-rebind')
  await verifyCrossDesktopRoundTrip(page, desktop, SHM_RED, 0)

  await closeWaylandWindow(page)
  await expectNoWaylandLeaks(page, desktop)
  expect(pageErrors).toEqual([])
})

async function runGpuRoundTrip(page: Page, binPath: string): Promise<void> {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  const desktop = await openDesktop(page)
  expect(await hasWorkerWebGpuAdapter(page)).toBe(true)

  await installBinary(page, binPath, await gpuGuest())
  await submit(page, binPath)
  await expect.poll(() => screen(page)).toContain('published')
  await verifyCrossDesktopRoundTrip(page, desktop, GPU_GREEN, 1)

  await page.locator('.wayland-window .wayland-close').first().click()
  await expect.poll(() => screen(page)).toContain('gpu-ended')
  await expectNoWaylandLeaks(page, desktop)
  expect(pageErrors).toEqual([])
}

test.describe('Chromium software WebGPU rebindSink', () => {
  test.skip(({ browserName }) => browserName !== 'chromium')

  test('WebGPU window survives A -> B -> A and abrupt B.close() on SwiftShader without revoking GPU binding', async ({
    playwright,
    baseURL,
  }) => {
    test.setTimeout(180_000)
    await withPersistentContext(
      playwright.chromium,
      { baseURL, args: SOFTWARE_WEBGPU_ARGS },
      async (context) => {
        await runGpuRoundTrip(await context.newPage(), '/home/user/gpu-rebind')
      },
      WorkspaceProfile.Warm,
    )
  })
})

test(
  'hardware WebGPU and SHM windows survive A -> B -> A and abrupt B.close() via DisplaySurface.rebindSink',
  { tag: HARDWARE_GPU_TAG },
  async ({ page }) => {
    test.setTimeout(180_000)
    await runGpuRoundTrip(page, '/home/user/hw-gpu-rebind')

    const desktop = await openDesktop(page)
    await installBinary(page, '/home/user/hw-shm-rebind', await buildWaylandShmGuestWasm())
    await submit(page, './hw-shm-rebind')
    await verifyCrossDesktopRoundTrip(page, desktop, SHM_RED, 0)
    await closeWaylandWindow(page)
    await expectNoWaylandLeaks(page, desktop)
  },
)
