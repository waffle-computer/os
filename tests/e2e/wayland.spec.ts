import { expect, type Page } from '@playwright/test'
import { existsSync, readFileSync } from 'node:fs'
import { command, installBinary, sampleCanvasPixel, screen, start, submit } from './console'
import { canvasDigest } from './desktop'
import { buildMalformedWaylandGuestWasm, buildWaylandShmGuestWasm } from './wayland-client'
import { test } from './workspace'

const GPU_REPLAY_CHUNK_RE = /\/assets\/service-(?!worker-|pipes-)[^/]+\.js$|\/gpu\/replay/

function trackGpuReplayRequests(page: Page): () => boolean {
  const urls: string[] = []
  page.on('request', (request) => {
    urls.push(request.url())
  })
  return () => urls.some((url) => GPU_REPLAY_CHUNK_RE.test(url))
}

async function closeWindowAndCheckPrompt(page: Page): Promise<void> {
  await page.locator('.wayland-window .wayland-close').first().click()
  await expect(page.locator('.wayland-window')).toHaveCount(0)
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
}

test('Wayland SHM guest maps real pixels with retained damage, handles close, and isolates malformed clients', async ({
  page,
}) => {
  const fetchedGpuReplay = trackGpuReplayRequests(page)
  await start(page)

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
  await closeWindowAndCheckPrompt(page)
  await command(page, 'pwd', '/home/user')
})

const westonWasmPath = process.env.WESTON_SIMPLE_SHM_WASM

test('unmodified weston-simple-shm animates live frames beside Ghostty and cleans up on close and SIGINT', async ({
  page,
}) => {
  test.skip(!westonWasmPath || !existsSync(westonWasmPath), 'WESTON_SIMPLE_SHM_WASM not set')

  const fetchedGpuReplay = trackGpuReplayRequests(page)
  await start(page)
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

  await closeWindowAndCheckPrompt(page)

  // Run 2: launch again, then terminate via SIGINT (Ctrl+C) in Ghostty.
  await submit(page, './weston-simple-shm')
  await expect(page.locator('.wayland-window').first()).toBeVisible()
  await page.locator('#terminal').click({ position: { x: 10, y: 10 } })
  await page.keyboard.press('Control+c')
  await expect(page.locator('.wayland-window')).toHaveCount(0)
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
  await command(page, 'pwd', '/home/user')
})
