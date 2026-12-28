import { expect, type Page } from '@playwright/test'
import type { ShellWm } from '../../src/ui'
import { ShellMode } from '../../src/shell-mode'
import { LayoutMode, WmCommandKind } from '../../src/wm'
import { closeWaylandWindow, installBinary, sampleCanvasPixel, screen, submit } from './console'
import {
  expectNoWaylandLeaks,
  hasWorkerWebGpuAdapter,
  openDesktop,
  setLayout,
  windowFrame,
  type DesktopModuleApi,
} from './desktop'
import { closeButton, openSystemMenu, systemButton, systemItem } from './desktop-controls'
import { gpuGuest, SOFTWARE_WEBGPU_ARGS } from './gpu-guest'
import { HARDWARE_GPU_TAG } from './gpu-mode'
import { shellOptions } from './shell-options'
import { buildWaylandShmGuestWasm } from './wayland-client'
import { test, withPersistentContext, WorkspaceProfile } from './workspace'

const CANVAS_SELECTOR = '.wayland-window .wayland-canvas'
const MAIN_OUTPUT = 'main'
const SECOND_OUTPUT = 'desktop-2'
const THIRD_OUTPUT = 'desktop-3'
const FOURTH_OUTPUT = 'desktop-4'
const SHM_RED: readonly [number, number, number] = [255, 32, 16]
const GPU_GREEN: readonly [number, number, number] = [0, 255, 0]
const CHANNEL_TOLERANCE = 6
const REBIND_GATE_KEY = '__wosRebindGate'

type DesktopHandle = Awaited<ReturnType<typeof openDesktop>>

interface RebindGateHandle {
  reset(hold: boolean): void
  state(): { readonly started: number; readonly heldCount: number }
  popupClosedAt(index: number): boolean
  releaseAll(): void
}

function installRebindGateScript(key: string): void {
  const REBIND_REQ = 'surface-rebind'
  const REBIND_RES = 'surface-rebound'
  const held: (() => void)[] = []
  const popups: Window[] = []
  const gate = {
    hold: false,
    started: 0,
    reset(hold: boolean) {
      this.hold = hold
      this.started = 0
    },
    state() {
      return { started: this.started, heldCount: held.length }
    },
    popupClosedAt(index: number) {
      return popups[index]?.closed ?? true
    },
    releaseAll() {
      this.hold = false
      while (held.length > 0) held.shift()!()
    },
  }
  Reflect.set(window, key, gate)

  const origOpen = window.open.bind(window)
  window.open = (...args: Parameters<Window['open']>): Window | null => {
    const child = origOpen(...args)
    if (child) popups.push(child)
    return child
  }

  const origPostMessage = Worker.prototype.postMessage
  Worker.prototype.postMessage = function (
    this: Worker,
    message: unknown,
    transfer?: unknown,
  ): void {
    const isRebind =
      typeof message === 'object' &&
      message !== null &&
      'type' in message &&
      message.type === REBIND_REQ
    if (isRebind) gate.started++
    Reflect.apply(origPostMessage, this, transfer === undefined ? [message] : [message, transfer])
  }

  const desc = Object.getOwnPropertyDescriptor(Worker.prototype, 'onmessage')
  if (!desc?.set) return
  const rawSet = desc.set
  const rawGet = desc.get
  const wrap = (handler: (this: Worker, event: MessageEvent) => unknown) =>
    function (this: Worker, event: MessageEvent) {
      const data: unknown = event.data
      const isReply =
        typeof data === 'object' && data !== null && 'type' in data && data.type === REBIND_RES
      if (!gate.hold || !isReply) return handler.call(this, event)
      held.push(() => handler.call(this, event))
    }
  Object.defineProperty(Worker.prototype, 'onmessage', {
    configurable: true,
    enumerable: desc.enumerable ?? true,
    get() {
      return rawGet?.call(this) ?? null
    },
    set(handler: ((this: Worker, event: MessageEvent) => unknown) | null) {
      rawSet.call(this, typeof handler === 'function' ? wrap(handler) : handler)
    },
  })
}

async function resetRebindGate(page: Page, hold: boolean): Promise<void> {
  await page.evaluate(
    ({ key, nextHold }) => {
      const gate = Reflect.get(window, key) as RebindGateHandle
      gate.reset(nextHold)
    },
    { key: REBIND_GATE_KEY, nextHold: hold },
  )
}

async function readRebindGate(page: Page): Promise<{ started: number; heldCount: number }> {
  return page.evaluate((key) => {
    const gate = Reflect.get(window, key) as RebindGateHandle
    return gate.state()
  }, REBIND_GATE_KEY)
}

async function isPopupClosedAt(page: Page, index: number): Promise<boolean> {
  return page.evaluate(
    ({ key, idx }) => {
      const gate = Reflect.get(window, key) as RebindGateHandle
      return gate.popupClosedAt(idx)
    },
    { key: REBIND_GATE_KEY, idx: index },
  )
}

async function releaseRebindGate(page: Page): Promise<void> {
  await page.evaluate((key) => {
    const gate = Reflect.get(window, key) as RebindGateHandle
    gate.releaseAll()
  }, REBIND_GATE_KEY)
}

function windowCanvasSelector(windowId: string): string {
  return `.wayland-window[data-window-id="${windowId}"] .wayland-canvas`
}

async function openSecondDesktop(main: Page): Promise<Page> {
  await main.bringToFront()
  await openSystemMenu(main)
  const [second] = await Promise.all([
    main.waitForEvent('popup'),
    systemItem(main, 'Open desktop').click(),
  ])
  await expect(systemButton(second)).toBeVisible()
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
  if (other) await expect(windowFrame(other, windowId)).toHaveCount(0)
  await owner.bringToFront()
  const frame = windowFrame(owner, windowId)
  await expect(frame).toBeVisible()
  const canvas = frame.locator('.wayland-canvas')
  await expect(canvas).toHaveCount(1)
  await expect(canvas).toHaveAttribute('data-surface', expectedSurface)
  const selector = windowCanvasSelector(windowId)
  await expect
    .poll(() => sampleCanvasPixel(owner, selector, 32, 32))
    .toEqual([expectedRgb[0], expectedRgb[1], expectedRgb[2], 255])
  await expect
    .poll(async () => matchesRgb(await sampleScreenshotCenter(owner, selector), expectedRgb))
    .toBe(true)
}

async function tryMoveWindow(
  desktop: DesktopHandle,
  windowId: string,
  outputId: string,
): Promise<boolean> {
  return desktop.evaluate(
    (api: DesktopModuleApi, args: { readonly id: string; readonly output: string }) =>
      api.moveWaylandWindow(args.id, args.output),
    { id: windowId, output: outputId },
  )
}

async function moveWindow(
  desktop: DesktopHandle,
  windowId: string,
  outputId: string,
): Promise<void> {
  expect(await tryMoveWindow(desktop, windowId, outputId)).toBe(true)
}

async function moveFromMenu(page: Page, destination: string) {
  await page.bringToFront()
  const menu = await openSystemMenu(page)
  await expect(systemItem(page, 'Move terminal to ' + destination)).toHaveCount(0)
  await systemItem(page, 'Move window to ' + destination).click()
  await expect(menu).toBeHidden()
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

  // The production menu must move the same live guest, including from the secondary document.
  await moveFromMenu(page, 'Desktop 2')
  await expectWaylandColor(second, windowId, surfaceId, expectedRgb, page)
  await moveFromMenu(second, 'Main desktop')
  await expectWaylandColor(page, windowId, surfaceId, expectedRgb, second)
  expect(await desktop.evaluate((d) => d.desktopSnapshot().gpuBindings)).toBe(expectedGpuBindings)

  // Move A -> B again, then abruptly close B -> automatic recovery back to Main with pixels intact.
  await moveWindow(desktop, windowId, SECOND_OUTPUT)
  await expectWaylandColor(second, windowId, surfaceId, expectedRgb, page)
  await second.close()
  await expectWaylandColor(page, windowId, surfaceId, expectedRgb)
  expect(await desktop.evaluate((d) => d.desktopSnapshot().gpuBindings)).toBe(expectedGpuBindings)
}

async function openTrackedDesktop(page: Page) {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  const desktop = await openDesktop(page)
  return { desktop, pageErrors }
}

async function launchShmWindow(page: Page, binPath: string) {
  await installBinary(page, binPath, await buildWaylandShmGuestWasm())
  await submit(page, binPath)
  await expect(page.locator(CANVAS_SELECTOR)).toHaveCount(1)
  const windowId = (await page.locator('.wayland-window').first().getAttribute('data-window-id'))!
  const surfaceId = (await page.locator(CANVAS_SELECTOR).first().getAttribute('data-surface'))!
  return { windowId, surfaceId }
}

async function verifyMixedSameDesktopRecovery(
  page: Page,
  shmBin: string,
  gpuBin: string,
): Promise<void> {
  const { desktop, pageErrors } = await openTrackedDesktop(page)
  expect(await hasWorkerWebGpuAdapter(page)).toBe(true)
  await setLayout(page, desktop, LayoutMode.Tiling)

  await installBinary(page, shmBin, await buildWaylandShmGuestWasm())
  await installBinary(page, gpuBin, await gpuGuest())

  // Launch a live SHM window in the background and a live GPU window alongside it.
  await submit(page, `${shmBin} & ${gpuBin}`)
  await expect.poll(() => screen(page)).toContain('published')
  await expect(page.locator('.wayland-window')).toHaveCount(2)
  const shmWindow = page.locator('.wayland-window', { hasText: 'waffle-wat-shm' })
  const gpuWindow = page.locator('.wayland-window', { hasText: 'GPU test' })
  const shmWindowId = (await shmWindow.getAttribute('data-window-id'))!
  const gpuWindowId = (await gpuWindow.getAttribute('data-window-id'))!
  expect(shmWindowId).not.toBe(gpuWindowId)
  const shmSurfaceId = (await shmWindow.locator('.wayland-canvas').getAttribute('data-surface'))!
  const gpuSurfaceId = (await gpuWindow.locator('.wayland-canvas').getAttribute('data-surface'))!
  await expectWaylandColor(page, shmWindowId, shmSurfaceId, SHM_RED)
  await expectWaylandColor(page, gpuWindowId, gpuSurfaceId, GPU_GREEN)
  expect(await desktop.evaluate((d) => d.desktopSnapshot().gpuBindings)).toBe(1)

  // Move BOTH live SHM and GPU windows onto the SAME secondary desktop, then close B abruptly.
  const second = await openSecondDesktop(page)
  await second.bringToFront()
  const layer = second.locator('.wos-wm')
  await expect(layer).toHaveAttribute('data-wm-mode', LayoutMode.Floating)
  for (const mode of [LayoutMode.Scrolling, LayoutMode.Tiling]) {
    await second.keyboard.press('Alt+Shift+Space')
    await expect(layer).toHaveAttribute('data-wm-mode', mode)
  }
  await expect(page.locator('.wos-wm')).toHaveAttribute('data-wm-mode', LayoutMode.Tiling)
  await moveWindow(desktop, shmWindowId, SECOND_OUTPUT)
  await moveWindow(desktop, gpuWindowId, SECOND_OUTPUT)
  await expect(page.locator(CANVAS_SELECTOR)).toHaveCount(0)
  await expectWaylandColor(second, shmWindowId, shmSurfaceId, SHM_RED, page)
  await expectWaylandColor(second, gpuWindowId, gpuSurfaceId, GPU_GREEN, page)
  expect(await desktop.evaluate((d) => d.desktopSnapshot().gpuBindings)).toBe(1)

  // Both windows must recover together onto Main with retained pixels and intact GPU binding.
  await second.close()
  await expectWaylandColor(page, shmWindowId, shmSurfaceId, SHM_RED)
  await expectWaylandColor(page, gpuWindowId, gpuSurfaceId, GPU_GREEN)
  expect(await desktop.evaluate((d) => d.desktopSnapshot().gpuBindings)).toBe(1)

  await closeButton(windowFrame(page, gpuWindowId)).click()
  await expect.poll(() => screen(page)).toContain('gpu-ended')
  await closeButton(windowFrame(page, shmWindowId)).click()
  await expectNoWaylandLeaks(page, desktop)
  expect(pageErrors).toEqual([])
}

test('Wayland SHM window survives A -> B -> A and abrupt B.close() via DisplaySurface.rebindSink', async ({
  page,
}) => {
  test.setTimeout(180_000)
  const { desktop, pageErrors } = await openTrackedDesktop(page)

  await installBinary(page, '/home/user/shm-rebind', await buildWaylandShmGuestWasm())
  await submit(page, './shm-rebind')
  await verifyCrossDesktopRoundTrip(page, desktop, SHM_RED, 0)

  await closeWaylandWindow(page)
  await expectNoWaylandLeaks(page, desktop)
  expect(pageErrors).toEqual([])
})

test('Wayland Move keeps keyboard focus through a title change and transfers on Enter', async ({
  page,
}) => {
  test.setTimeout(180_000)
  // Drive a title-only frame while the guest has yielded its keyboard to the menu.
  await shellOptions(
    page,
    '',
    (presentation) => `{ presentation: {
      ...${presentation},
      mount(ctx) {
        ctx.main.testWindows = ctx.wm
        return ${presentation}.mount(ctx)
      }
    } }`,
    ShellMode.Desktop,
    1,
  )
  const { desktop, pageErrors } = await openTrackedDesktop(page)
  const { windowId, surfaceId } = await launchShmWindow(page, '/home/user/shm-menu')
  await expectWaylandColor(page, windowId, surfaceId, SHM_RED)
  const second = await openSecondDesktop(page)
  await page.bringToFront()
  const menu = await openSystemMenu(page)
  const move = systemItem(page, 'Move window to Desktop 2')
  await systemItem(page, 'Show Desktop 2').focus()
  await page.keyboard.press('ArrowDown')
  await expect(move).toBeFocused()
  const held = await move.elementHandle()
  const title = 'Renamed guest'
  await page.locator('main.waffle-desktop').evaluate(
    (main, update) => {
      const { engine } = (main as HTMLElement & { testWindows: ShellWm }).testWindows
      engine.run([update])
      engine.frame.flush()
    },
    { kind: WmCommandKind.UpdateWindow, id: windowId, title } as const,
  )
  await expect(windowFrame(page, windowId).locator('.window-title')).toHaveText(title)
  expect(await move.evaluate((node, original) => node === original, held)).toBe(true)
  await expect(move).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(menu).toBeHidden()
  await expectWaylandColor(second, windowId, surfaceId, SHM_RED, page)
  await second.close()
  await expectWaylandColor(page, windowId, surfaceId, SHM_RED)
  await closeWaylandWindow(page)
  await expectNoWaylandLeaks(page, desktop)
  expect(pageErrors).toEqual([])
})

test('Wayland window recovers cleanly when target or source desktop closes mid-move', async ({
  page,
}) => {
  test.setTimeout(180_000)
  await page.addInitScript(installRebindGateScript, REBIND_GATE_KEY)
  const { desktop, pageErrors } = await openTrackedDesktop(page)
  const { windowId, surfaceId } = await launchShmWindow(page, '/home/user/shm-inflight')
  await expectWaylandColor(page, windowId, surfaceId, SHM_RED)

  // 1. Hold the A -> B rebind reply in flight, close target B while held, then release -> rollback to Main.
  const second = await openSecondDesktop(page)
  await resetRebindGate(page, true)
  const moveToB = tryMoveWindow(desktop, windowId, SECOND_OUTPUT)
  await expect.poll(() => readRebindGate(page)).toEqual({ started: 1, heldCount: 1 })
  await second.close()
  await expect.poll(() => isPopupClosedAt(page, 0)).toBe(true)
  await releaseRebindGate(page)
  expect(await moveToB).toBe(false)
  await expectWaylandColor(page, windowId, surfaceId, SHM_RED)
  expect(await desktop.evaluate((d) => d.desktopSnapshot().focusedId)).toBe(windowId)

  // 2. Move to C, hold the C -> D rebind reply in flight, close source C while held (D stays open),
  //    wait for Main recovery's pipelined rebind to queue, then release and verify Main while D is still open.
  const third = await openSecondDesktop(page)
  await moveWindow(desktop, windowId, THIRD_OUTPUT)
  await expectWaylandColor(third, windowId, surfaceId, SHM_RED, page)

  const fourth = await openSecondDesktop(page)
  await resetRebindGate(page, true)
  const moveToD = tryMoveWindow(desktop, windowId, FOURTH_OUTPUT)
  await expect.poll(() => readRebindGate(page)).toEqual({ started: 1, heldCount: 1 })
  await third.close()
  await expect.poll(() => isPopupClosedAt(page, 1)).toBe(true)
  await expect.poll(() => readRebindGate(page)).toEqual({ started: 2, heldCount: 2 })
  await releaseRebindGate(page)
  expect(await moveToD).toBe(false)
  await expectWaylandColor(page, windowId, surfaceId, SHM_RED, fourth)
  expect(await desktop.evaluate((d) => d.desktopSnapshot().focusedId)).toBe(windowId)
  await fourth.close()

  await closeWaylandWindow(page)
  await expectNoWaylandLeaks(page, desktop)
  expect(pageErrors).toEqual([])
})

async function runGpuRoundTrip(page: Page, binPath: string): Promise<void> {
  const { desktop, pageErrors } = await openTrackedDesktop(page)
  expect(await hasWorkerWebGpuAdapter(page)).toBe(true)

  await installBinary(page, binPath, await gpuGuest())
  await submit(page, binPath)
  await expect.poll(() => screen(page)).toContain('published')
  await verifyCrossDesktopRoundTrip(page, desktop, GPU_GREEN, 1)

  await closeButton(page.locator('.wayland-window')).click()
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

  test('mixed live SHM and WebGPU windows on the same desktop recover together when B closes', async ({
    playwright,
    baseURL,
  }) => {
    test.setTimeout(180_000)
    await withPersistentContext(
      playwright.chromium,
      { baseURL, args: SOFTWARE_WEBGPU_ARGS },
      async (context) => {
        await verifyMixedSameDesktopRecovery(
          await context.newPage(),
          '/home/user/sw-mixed-shm',
          '/home/user/sw-mixed-gpu',
        )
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

test(
  'mixed live SHM and hardware WebGPU windows on the same desktop recover together when B closes',
  { tag: HARDWARE_GPU_TAG },
  async ({ page }) => {
    test.setTimeout(180_000)
    await verifyMixedSameDesktopRecovery(page, '/home/user/hw-mixed-shm', '/home/user/hw-mixed-gpu')
  },
)
