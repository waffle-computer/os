import { expect, type Page } from '@playwright/test'
import { command, installBinary, sampleCanvasPixel, screen, submit } from './console'
import { expectNoWaylandLeaks, isGpuReplayUrl, loadDesktopModule, openDesktop } from './desktop'
import { closeButton } from './desktop-controls'
import { SUCCESSOR } from './gpu-exec'
import { Guest, gpuGuest, SOFTWARE_WEBGPU_ARGS } from './gpu-guest'
import { buildWaylandShmGuestWasm } from './wayland-client'
import { test, withPersistentContext, WorkspaceProfile } from './workspace'

test('idle PTY commands and SHM leave replay unloaded, then a guest discovers desktop graphics', async ({
  page,
}) => {
  test.setTimeout(180_000)
  const replay = trackReplay(page)
  await openDesktop(page)
  expect(replay).toEqual([])
  for (let i = 0; i < 12; i++) await command(page, `echo idle-${i}`, `idle-${i}`)
  expect(replay).toEqual([])
  await installBinary(page, '/home/user/shm', await buildWaylandShmGuestWasm())
  await submit(page, './shm')
  const canvas = '.wayland-window .wayland-canvas'
  await expect.poll(() => sampleCanvasPixel(page, canvas, 32, 32)).toEqual([255, 32, 16, 255])
  const close = closeButton(page.locator('.wayland-window').first())
  await close.click()
  await expect.poll(() => screen(page)).toMatch(/~\n❯$/)
  expect(replay).toEqual([])
  await checkGuest(page, replay)
})

async function checkGuest(page: Page, replay: string[], requireAdapter = false) {
  const canvas = '.wayland-window .wayland-canvas'
  const close = closeButton(page.locator('.wayland-window').first())
  const platform = await page.evaluate(async () => ({
    capable: 'gpu' in navigator,
    adapter: Boolean(await navigator.gpu?.requestAdapter()),
  }))
  if (requireAdapter) expect(platform.adapter).toBe(true)
  await installBinary(page, '/home/user/probe', await gpuGuest(Guest.Registry))
  // The desktop session covers even guests without GPU imports. Discovery must stay lazy.
  await command(page, './probe', platform.capable ? 'global-ok' : 'no-global')
  expect(replay).toEqual([])
  await installBinary(page, '/home/user/gpu', await gpuGuest())
  await submit(page, './gpu')
  if (platform.adapter) {
    await expect.poll(() => screen(page)).toContain('published')
    await expect.poll(() => sampleCanvasPixel(page, canvas, 32, 32)).toEqual([0, 255, 0, 255])
    await close.click()
    await expect.poll(() => screen(page)).toContain('gpu-ended')
  } else {
    await expect.poll(() => screen(page)).toContain(platform.capable ? 'no-device' : 'no-global')
  }
  expect(replay.length > 0).toBe(platform.capable)
  await expect(page.locator('.wayland-window')).toHaveCount(0)
  await expect.poll(() => screen(page)).toMatch(/~\n❯$/)
  await command(page, 'pwd', '/home/user')
}

function trackReplay(page: Page) {
  const replay: string[] = []
  page.on('request', (request) => {
    if (isGpuReplayUrl(request.url())) replay.push(request.url())
  })
  return replay
}

test.describe('Chromium software WebGPU', () => {
  test.skip(({ browserName }) => browserName !== 'chromium')
  test('publishes GPU frames, preserves SHM across exec and revokes on GPU close', async ({
    playwright,
    baseURL,
  }) => {
    await withPersistentContext(
      playwright.chromium,
      { baseURL, args: SOFTWARE_WEBGPU_ARGS },
      async (context) => {
        const page = await context.newPage()
        const replay = trackReplay(page)
        await openDesktop(page)
        await checkGuest(page, replay, true)
        await installBinary(page, SUCCESSOR, await gpuGuest(Guest.Successor))
        await installBinary(page, '/home/user/inherit', await gpuGuest(Guest.Exec))
        await submit(page, './inherit')
        await expect.poll(() => screen(page)).toContain('~\n❯ ./inherit\npublished')
        await expect(page.locator('.wayland-window')).toHaveCount(2)
        await expect
          .poll(() => sampleCanvasPixel(page, '.wayland-window .wayland-canvas', 32, 32))
          .toEqual([255, 0, 0, 255])
        await expect
          .poll(() =>
            sampleCanvasPixel(page, '.wayland-window + .wayland-window .wayland-canvas', 32, 32),
          )
          .toEqual([0, 255, 0, 255])
        await closeButton(page.locator('.wayland-window').last()).click()
        await expect
          .poll(() => screen(page))
          .toContain('~\n❯ ./inherit\npublished\ngpu-ended\n~\n❯')
        await expect(page.locator('.wayland-window')).toHaveCount(0)
      },
      WorkspaceProfile.Warm,
    )
  })

  test('maps HiDPI scale=2 WebGPU windows without revoking on post-map configure', async ({
    playwright,
    baseURL,
  }) => {
    await withPersistentContext(
      playwright.chromium,
      {
        baseURL,
        viewport: { width: 1280, height: 800 },
        deviceScaleFactor: 2,
        args: SOFTWARE_WEBGPU_ARGS,
      },
      async (context) => {
        const page = await context.newPage()
        const pageErrors: string[] = []
        page.on('pageerror', (error) => pageErrors.push(error.message))
        await openDesktop(page)
        expect(await page.evaluate(() => window.devicePixelRatio)).toBe(2)

        await installBinary(page, '/home/user/hidpi-gpu', await gpuGuest(Guest.HiDpi))
        await submit(page, './hidpi-gpu')
        await expect.poll(() => screen(page)).toContain('published\nframe2-ok')

        const canvas = '.wayland-window .wayland-canvas'
        // A second buffer can arrive before the frame finishes scaling into place.
        const geometry = () =>
          page.evaluate((sel) => {
            const el = document.querySelector<HTMLCanvasElement>(sel)
            if (!el) return null
            const rect = el.getBoundingClientRect()
            return {
              bufferWidth: el.width,
              bufferHeight: el.height,
              cssWidth: Math.round(rect.width),
              cssHeight: Math.round(rect.height),
            }
          }, canvas)
        await expect.poll(geometry).toEqual({
          bufferWidth: 400,
          bufferHeight: 320,
          cssWidth: 200,
          cssHeight: 160,
        })
        await expect.poll(() => sampleCanvasPixel(page, canvas, 200, 160)).toEqual([0, 0, 255, 255])

        await closeButton(page.locator('.wayland-window').first()).click()
        await expect.poll(() => screen(page)).toContain('published\nframe2-ok\ngpu-ended\n~\n❯')
        const desktop = await loadDesktopModule(page)
        await expectNoWaylandLeaks(page, desktop)
        expect(pageErrors).toEqual([])
      },
      WorkspaceProfile.Warm,
    )
  })
})
