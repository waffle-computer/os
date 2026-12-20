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
import { buildMalformedWaylandGuestWasm, buildWaylandShmGuestWasm } from './wayland-client'
import { test } from './workspace'

const RUNTIME_HOST_CHUNK = /\/assets\/runtime-host-[\w-]{8}\.js$/
const STATIONARY_CHUNK = /\/assets\/host-crossing-[\w-]{8}\.js$/
const COMPOSITOR_WORKER_CHUNK = /\/assets\/worker-[\w-]{8}\.js$/

function trackRequests(page: Page) {
  const urls: string[] = []
  page.on('request', (request) => {
    urls.push(request.url())
  })
  return {
    fetchedGpuReplay: () => urls.some((url) => isGpuReplayUrl(url)),
    fetched: (pattern: RegExp) => urls.some((url) => pattern.test(url)),
  }
}

test('Wayland SHM guest maps real pixels with retained damage, handles close, and isolates malformed clients', async ({
  page,
}) => {
  const requests = trackRequests(page)
  await openDesktop(page)

  // Before any Wayland client connects, the compositor runtime, worker, and DOM stay unloaded.
  expect(requests.fetched(RUNTIME_HOST_CHUNK)).toBe(false)
  expect(requests.fetched(STATIONARY_CHUNK)).toBe(false)
  expect(requests.fetched(COMPOSITOR_WORKER_CHUNK)).toBe(false)
  await expect(page.locator('.wos-ime-input')).toHaveCount(0)
  await expect(page.locator('.wos-popup-layer')).toHaveCount(0)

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

  // First Wayland client lazily loads the compositor runtime and worker, never stationary.
  expect(requests.fetched(RUNTIME_HOST_CHUNK)).toBe(true)
  expect(requests.fetched(COMPOSITOR_WORKER_CHUNK)).toBe(true)
  expect(requests.fetched(STATIONARY_CHUNK)).toBe(false)
  await expect(page.locator('.wos-ime-input')).toHaveCount(1)
  await expect(page.locator('.wos-popup-layer')).toHaveCount(1)

  // Wait for Frame 2 partial red center patch while outer border preserves Frame 1 blue pixels.
  await expect
    .poll(() => sampleCanvasPixel(page, '.wayland-window .wayland-canvas', 32, 32))
    .toEqual([0xff, 0x20, 0x10, 0xff])
  expect(await sampleCanvasPixel(page, '.wayland-window .wayland-canvas', 4, 4)).toEqual([
    0x10, 0x20, 0xff, 0xff,
  ])

  // Zero GPU replay chunk fetches.
  expect(requests.fetchedGpuReplay()).toBe(false)

  // Close via titlebar close button -> xdg_toplevel.close -> guest exits -> prompt returns.
  await closeWaylandWindow(page)
  await command(page, 'pwd', '/home/user')
})

async function expectNoCompositorDom(page: Page): Promise<void> {
  await expect(page.locator('.wos-ime-input')).toHaveCount(0)
  await expect(page.locator('.wos-popup-layer')).toHaveCount(0)
  await expect(page.locator('.wayland-window')).toHaveCount(0)
}

test('failed compositor worker download disconnects waiting and subsequent Wayland guests and removes compositor DOM', async ({
  page,
  context,
}) => {
  await context.route(COMPOSITOR_WORKER_CHUNK, (route) => route.abort('failed'))
  const requests = trackRequests(page)
  const desktop = await openDesktop(page)

  const guestWasm = await buildWaylandShmGuestWasm()
  await installBinary(page, '/home/user/wl-shm', guestWasm)

  // First guest triggers lazy activation, worker fetch aborts before Ready, and guest exits cleanly.
  await submit(page, './wl-shm; echo FIRST_DONE')
  await expect.poll(() => screen(page)).toContain('Compositor worker error')
  expect(requests.fetched(RUNTIME_HOST_CHUNK)).toBe(true)
  expect(requests.fetched(COMPOSITOR_WORKER_CHUNK)).toBe(true)
  await expectNoCompositorDom(page)

  if (await desktop.evaluate((d) => d.desktopSnapshot().consoleOpen)) {
    await page.getByRole('button', { name: 'Console', exact: true }).click()
  }
  await expect.poll(() => desktop.evaluate((d) => d.desktopSnapshot().consoleInFront)).toBe(false)
  await expect.poll(() => screen(page)).toContain('FIRST_DONE\n~ $')

  // Subsequent guest connects after Wayland teardown and exits immediately instead of hanging.
  await command(page, './wl-shm; echo SECOND_DONE', 'SECOND_DONE')
  await expectNoCompositorDom(page)
  await command(page, 'pwd', '/home/user')
})

const westonWasmPath = process.env.WESTON_SIMPLE_SHM_WASM

test('unmodified weston-simple-shm animates live frames beside Ghostty and cleans up on close and SIGINT', async ({
  page,
}) => {
  test.skip(!westonWasmPath || !existsSync(westonWasmPath), 'WESTON_SIMPLE_SHM_WASM not set')

  const requests = trackRequests(page)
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

  expect(requests.fetchedGpuReplay()).toBe(false)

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
