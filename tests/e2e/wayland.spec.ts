import { expect, type Page } from '@playwright/test'
import { existsSync, readFileSync } from 'node:fs'
import {
  closeWaylandWindow,
  command,
  installBinary,
  sampleCanvasPixel,
  screen,
  submit,
} from './console'
import { canvasDigest, FIRST_TERMINAL, focusWindow, isGpuReplayUrl, openDesktop } from './desktop'
import {
  buildCloseMidRevisionGuestWasm,
  buildMalformedWaylandGuestWasm,
  buildNestedSubsurfaceGuestWasm,
  buildSubsurfaceReshowGuestWasm,
  buildSubsurfaceUnmapGuestWasm,
  buildWaylandShmGuestWasm,
  UnmapTiming,
} from './wayland-client'
import { closeBeforeLatchAnswer } from './worker-messages'
import { test } from './workspace'

function trackGpuReplayRequests(page: Page): () => boolean {
  const urls: string[] = []
  page.on('request', (request) => {
    urls.push(request.url())
  })
  return () => urls.some((url) => isGpuReplayUrl(url))
}

test('Wayland SHM guest maps real pixels with retained damage, handles close, and isolates malformed clients', async ({
  page,
}) => {
  const fetchedGpuReplay = trackGpuReplayRequests(page)
  await openDesktop(page)

  // Verify malformed client is cleanly rejected without hurting the compositor or terminal.
  const badWasm = await buildMalformedWaylandGuestWasm()
  await installBinary(page, '/home/user/wl-bad', badWasm)
  await command(page, './wl-bad', '')

  // Now run the full real SHM guest over AF_UNIX + memfd + SCM_RIGHTS.
  const goodWasm = await buildWaylandShmGuestWasm()
  await installBinary(page, '/home/user/wl-shm', goodWasm)
  await submit(page, './wl-shm')

  const win = page.locator('.wayland-window').first()
  await expect(win).toBeVisible()
  await expect(win.locator('.wayland-title')).toHaveText('waffle-wat-shm')

  // Wait for Frame 2 partial red center patch while outer border preserves Frame 1 blue pixels.
  await expect
    .poll(() => sampleCanvasPixel(page, '.wayland-window .wayland-canvas', 32, 32))
    .toEqual([0xff, 0x20, 0x10, 0xff])
  expect(await sampleCanvasPixel(page, '.wayland-window .wayland-canvas', 4, 4)).toEqual([
    0x10, 0x20, 0xff, 0xff,
  ])

  // Zero GPU replay chunk fetches.
  expect(fetchedGpuReplay()).toBe(false)

  // Close via titlebar close button -> xdg_toplevel.close -> guest exits -> prompt returns.
  await closeWaylandWindow(page)
  await command(page, 'pwd', '/home/user')
})

const UNMAP_CASES = [
  ['sent with that frame', UnmapTiming.SameWrite],
  ['sent right after that frame', UnmapTiming.NextWrite],
  ['sent while that frame is presented', UnmapTiming.OnRelease],
] as const

for (const [when, timing] of UNMAP_CASES) {
  test(`a window shows its last frame without the subsurface whose unmap is ${when}`, async ({
    page,
  }) => {
    await openDesktop(page)
    await installBinary(page, '/home/user/wl-sub', await buildSubsurfaceUnmapGuestWasm(timing))
    await submit(page, './wl-sub')
    await expect(page.locator('.wayland-window .wayland-title')).toHaveText('waffle-wat-subsurface')

    await expect
      .poll(() => sampleCanvasPixel(page, '.wayland-window .wayland-canvas', 32, 32))
      .toEqual([0xff, 0x20, 0x10, 0xff])
    // The unmap still applies, after the frame.
    await expect
      .poll(() => sampleCanvasPixel(page, '.wayland-subsurface-canvas', 4, 4))
      .toEqual([0, 0, 0, 0])
    await expect(page.locator('.wayland-subsurface-canvas')).toHaveCount(1)

    await closeWaylandWindow(page)
    await command(page, 'pwd', '/home/user')
  })
}

test('a subsurface hidden below its parent subsurface neither appears nor takes input', async ({
  page,
}) => {
  await openDesktop(page)
  await installBinary(page, '/home/user/wl-nested', await buildNestedSubsurfaceGuestWasm())
  await submit(page, './wl-nested')
  await expect
    .poll(() => sampleCanvasPixel(page, '.wayland-window .wayland-canvas', 20, 40))
    .toEqual([0xff, 0x20, 0x10, 0xff])

  const subsurfaces = page.locator('.wayland-subsurface-canvas')
  await expect(subsurfaces).toHaveCount(1)
  await expect(subsurfaces).toHaveCSS('width', '24px')
  // The window's own 64 pixel surface ends here, and nothing may follow it.
  const below = await page.locator('.wayland-window .wayland-canvas').evaluate((canvas) => {
    const { left, bottom } = canvas.getBoundingClientRect()
    return document.elementFromPoint(left + 4, bottom + 4)?.tagName
  })
  expect(below).toBeDefined()
  expect(below).not.toBe('CANVAS')

  await closeWaylandWindow(page)
  await command(page, 'pwd', '/home/user')
})

test('a subsurface hidden and shown again during its first frame keeps its place', async ({
  page,
}) => {
  await openDesktop(page)
  await installBinary(page, '/home/user/wl-reshow', await buildSubsurfaceReshowGuestWasm(40, 30))
  await submit(page, './wl-reshow')
  const subsurface = page.locator('.wayland-subsurface-canvas')
  await expect
    .poll(() => sampleCanvasPixel(page, '.wayland-subsurface-canvas', 4, 4))
    .toEqual([0x10, 0x20, 0xff, 0xff])
  await expect(subsurface).toHaveCSS('left', '40px')
  await expect(subsurface).toHaveCSS('top', '30px')

  await closeWaylandWindow(page)
  await command(page, 'pwd', '/home/user')
})

test('a window that closes while the display shows its last frame stays closed', async ({
  page,
}) => {
  await closeBeforeLatchAnswer(page)
  await openDesktop(page)
  await installBinary(page, '/home/user/wl-close', await buildCloseMidRevisionGuestWasm())
  await command(page, './wl-close', '')
  await expect.poll(() => page.evaluate(() => window.latchAnsweredAfterClose)).toBe(true)

  await command(page, 'pwd', '/home/user')
  await expect(page.locator('.wayland-window')).toHaveCount(0)
})

const westonWasmPath = process.env.WESTON_SIMPLE_SHM_WASM

test('unmodified weston-simple-shm animates live frames beside Ghostty and cleans up on close and SIGINT', async ({
  page,
}) => {
  test.skip(!westonWasmPath || !existsSync(westonWasmPath), 'WESTON_SIMPLE_SHM_WASM not set')

  const fetchedGpuReplay = trackGpuReplayRequests(page)
  const desktop = await openDesktop(page)
  const westonBytes = new Uint8Array(readFileSync(westonWasmPath!))
  await installBinary(page, '/home/user/weston-simple-shm', westonBytes)

  // Run 1: animate live frames, then close via xdg_toplevel.close button.
  await submit(page, './weston-simple-shm')
  const win = page.locator('.wayland-window').first()
  await expect(win).toBeVisible()
  await expect(win.locator('.wayland-title')).toHaveText('simple-shm')

  await expect
    .poll(async () => (await canvasDigest(page, '.wayland-window .wayland-canvas')).nonBlack)
    .toBeGreaterThan(100)
  const firstFrame = await canvasDigest(page, '.wayland-window .wayland-canvas')
  expect(firstFrame.width).toBe(256)
  expect(firstFrame.height).toBe(256)

  await expect
    .poll(async () => (await canvasDigest(page, '.wayland-window .wayland-canvas')).hash)
    .not.toBe(firstFrame.hash)

  expect(fetchedGpuReplay()).toBe(false)

  await closeWaylandWindow(page)

  // Run 2: launch again, then terminate via SIGINT (Ctrl+C) in Ghostty.
  await submit(page, './weston-simple-shm')
  await expect(page.locator('.wayland-window').first()).toBeVisible()
  await focusWindow(page, desktop, FIRST_TERMINAL)
  await page.keyboard.press('Control+c')
  await expect(page.locator('.wayland-window')).toHaveCount(0)
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
  await command(page, 'pwd', '/home/user')
})
