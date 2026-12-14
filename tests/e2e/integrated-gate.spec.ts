import {
  expect,
  type BrowserContext,
  type Page,
  type PlaywrightWorkerOptions,
  type PlaywrightWorkerArgs,
} from '@playwright/test'
import { existsSync, readFileSync } from 'node:fs'
import { LayoutMode, type LayoutModeValue } from '../../src/wm'
import { command, installBinary, sampleCanvasPixel, screen, start, submit } from './console'
import { canvasDigest, clickUncovered, focusWindow, loadDesktopModule } from './desktop'
import { gpuGuest, SOFTWARE_WEBGPU_ARGS } from './gpu-guest'
import { buildWaylandShmGuestWasm } from './wayland-client'
import { test } from './workspace'

// Real compiled clients run when their paths are set. Otherwise the built-in guests keep the
// three-window gate running everywhere.
const WESTON_WASM = process.env.WESTON_SIMPLE_SHM_WASM
const TRIANGLE_WASM = process.env.WAFFLE_WGPU_TRIANGLE_WASM
const PRIMARY = 'terminal-1'
const PROMPT = /~ \$$/
const SHM_RED = [0xff, 0x20, 0x10, 0xff]
const GPU_GREEN = [0, 255, 0, 255]
// The triangle's fragment color (0.15, 0.85, 0.65) in an 8-bit target.
const TRIANGLE_FILL = [38, 217, 166, 255]
// The left button's evdev code.
const BTN_LEFT = 272

type Desktop = Awaited<ReturnType<typeof loadDesktopModule>>

/** A pixel a client is known to draw; `at` defaults to the canvas center. */
interface Mark {
  readonly color: readonly number[]
  readonly at?: readonly [x: number, y: number]
}

interface WaylandApp {
  readonly path: string
  readonly title: string
  /** True for a compiled client that keeps drawing new frames. */
  readonly animated: boolean
  readonly mark?: Mark
  readonly bytes: () => Promise<Uint8Array>
}

function resolveCompiledBinary(envName: string, path: string | undefined): string | undefined {
  if (path === undefined || path === '') return undefined
  if (!existsSync(path)) {
    throw new Error(`${envName} points to a missing binary: ${path}`)
  }
  return path
}

function shmApp(): WaylandApp {
  const wasmPath = resolveCompiledBinary('WESTON_SIMPLE_SHM_WASM', WESTON_WASM)
  if (wasmPath)
    return {
      path: '/home/user/weston-simple-shm',
      title: 'simple-shm',
      animated: true,
      bytes: async () => new Uint8Array(readFileSync(wasmPath)),
    }
  return {
    path: '/home/user/wl-shm',
    title: 'waffle-wat-shm',
    animated: false,
    // The built-in guest paints a red patch over its blue first frame after one callback.
    mark: { color: SHM_RED, at: [32, 32] },
    bytes: buildWaylandShmGuestWasm,
  }
}

function gpuApp(): WaylandApp {
  const wasmPath = resolveCompiledBinary('WAFFLE_WGPU_TRIANGLE_WASM', TRIANGLE_WASM)
  if (wasmPath)
    return {
      path: '/home/user/hello-triangle',
      title: 'waffle-wgpu-triangle',
      animated: true,
      mark: { color: TRIANGLE_FILL },
      bytes: async () => new Uint8Array(readFileSync(wasmPath)),
    }
  return {
    path: '/home/user/gpu',
    title: 'GPU test',
    animated: false,
    mark: { color: GPU_GREEN, at: [32, 32] },
    bytes: () => gpuGuest(),
  }
}

function windowOf(page: Page, app: WaylandApp) {
  return page.locator('.wayland-window', {
    has: page.locator('.wayland-title', { hasText: app.title }),
  })
}

async function canvasOf(page: Page, app: WaylandApp) {
  const id = await windowOf(page, app).getAttribute('data-window-id')
  return `.wayland-window[data-window-id="${id}"] .wayland-canvas`
}

async function centerPixel(page: Page, canvas: string) {
  const { width, height } = await canvasDigest(page, canvas)
  return sampleCanvasPixel(page, canvas, Math.floor(width / 2), Math.floor(height / 2))
}

function near(actual: readonly number[], expected: readonly number[]) {
  return actual.every((value, i) => Math.abs(value - expected[i]!) <= 2)
}

async function launch(page: Page, app: WaylandApp) {
  await installBinary(page, app.path, await app.bytes())
  await submit(page, '.' + app.path.slice('/home/user'.length))
  await expect(windowOf(page, app)).toBeVisible()
}

async function openTerminal(page: Page, desktop: Desktop) {
  const id = await desktop.evaluate((d) => d.openNewTerminal())
  expect(id).not.toBeNull()
  await expect.poll(() => screen(page)).toContain('Welcome to Waffle OS (wasm32-wasi)\n~ $')
  return id!
}

async function markPixel(page: Page, canvas: string, mark: Mark) {
  if (mark.at) return sampleCanvasPixel(page, canvas, mark.at[0], mark.at[1])
  return centerPixel(page, canvas)
}

async function nonBlankHash(page: Page, canvas: string) {
  let hash = 0
  await expect
    .poll(async () => {
      const digest = await canvasDigest(page, canvas)
      if (digest.nonBlack <= 100) return false
      hash = digest.hash
      return true
    })
    .toBe(true)
  return hash
}

/**
 * Waits for real pixels and the client's mark, then captures a fresh non-blank baseline hash
 * and waits for a further non-blank frame change from animated clients.
 */
async function expectFrames(page: Page, app: WaylandApp) {
  const canvas = await canvasOf(page, app)
  await nonBlankHash(page, canvas)
  const mark = app.mark
  if (mark)
    await expect.poll(async () => near(await markPixel(page, canvas, mark), mark.color)).toBe(true)
  if (!app.animated) return
  const baseline = await nonBlankHash(page, canvas)
  await expect
    .poll(async () => {
      const digest = await canvasDigest(page, canvas)
      return digest.nonBlack > 100 && digest.hash !== baseline
    })
    .toBe(true)
}

async function swapLayout(page: Page, desktop: Desktop, mode: LayoutModeValue) {
  await desktop.evaluate((d, layout) => d.setLayoutMode(layout), mode)
  await expect(page.locator(`.wos-wm-${mode}`)).toBeVisible()
}

/** Runs a command in a live terminal while Wayland clients keep running. */
async function liveCommand(page: Page, desktop: Desktop, terminal: string, word: string) {
  await focusWindow(page, desktop, terminal)
  await command(page, `echo ${word}`, word)
}

async function closeWindow(page: Page, app: WaylandApp) {
  const id = await windowOf(page, app).getAttribute('data-window-id')
  await clickUncovered(page, `.wayland-window[data-window-id="${id}"] .wayland-close`)
  await expect(windowOf(page, app)).toHaveCount(0)
}

async function expectOutput(
  page: Page,
  desktop: Desktop,
  terminal: string,
  output: string,
  timeout?: number,
) {
  await focusWindow(page, desktop, terminal)
  await expect.poll(() => screen(page), timeout ? { timeout } : undefined).toContain(output)
}

async function expectPrompt(page: Page, desktop: Desktop, terminal: string) {
  await focusWindow(page, desktop, terminal)
  await expect.poll(() => screen(page)).toMatch(PROMPT)
}

/** No Wayland window, surface, canvas or GPU binding survives its client. */
async function expectNoLeaks(page: Page, desktop: Desktop) {
  await expect(page.locator('.wayland-window')).toHaveCount(0)
  await expect(page.locator('.wayland-canvas, .wayland-subsurface-canvas')).toHaveCount(0)
  await expect
    .poll(() => desktop.evaluate((d) => d.desktopSnapshot()))
    .toMatchObject({ waylandSurfaces: 0, gpuBindings: 0, popupCount: 0 })
  const ids = await desktop.evaluate((d) => d.desktopSnapshot().windowIds)
  expect(ids.every((id) => id.startsWith('terminal-'))).toBe(true)
}

test('SHM client and Ghostty run together across floating and scrolling layouts', async ({
  page,
}) => {
  test.setTimeout(240_000)
  const shm = shmApp()
  await start(page)
  const desktop = await loadDesktopModule(page)
  await launch(page, shm)
  await expectFrames(page, shm)
  const terminal = await openTerminal(page, desktop)
  await command(page, 'echo LIVE_FLOATING', 'LIVE_FLOATING')

  await swapLayout(page, desktop, LayoutMode.Scrolling)
  await expectFrames(page, shm)
  await liveCommand(page, desktop, terminal, 'LIVE_SCROLLING')
  await swapLayout(page, desktop, LayoutMode.Floating)
  await expectFrames(page, shm)
  await liveCommand(page, desktop, terminal, 'LIVE_FLOATING_AGAIN')

  if (shm.animated) {
    // weston-simple-shm exits on Escape, which proves keyboard input reached the guest.
    await focusWindow(page, desktop, (await windowOf(page, shm).getAttribute('data-window-id'))!)
    await page.keyboard.press('Escape')
    await expect(windowOf(page, shm)).toHaveCount(0)
    await expectPrompt(page, desktop, PRIMARY)
    await swapLayout(page, desktop, LayoutMode.Scrolling)
    await launch(page, shm)
    await expectFrames(page, shm)
  }
  await closeWindow(page, shm)
  await expectPrompt(page, desktop, PRIMARY)
  await expectNoLeaks(page, desktop)
  await command(page, 'pwd', '/home/user')
})

async function launchWebGpuContext(
  browserName: PlaywrightWorkerOptions['browserName'],
  playwright: PlaywrightWorkerArgs['playwright'],
  baseURL: string | undefined,
) {
  const args = browserName === 'chromium' ? SOFTWARE_WEBGPU_ARGS : []
  return playwright[browserName].launchPersistentContext('', { baseURL, args })
}

/** The display worker renders WebGPU, so the engine must offer an adapter inside a Worker. */
async function workerAdapter(page: Page) {
  return page.evaluate(async () => {
    const source =
      'onmessage = async () => postMessage(Boolean(await navigator.gpu?.requestAdapter()))'
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
    const worker = new Worker(url)
    try {
      return await new Promise<boolean>((resolve) => {
        worker.onmessage = (event) => resolve(event.data === true)
        worker.onerror = () => resolve(false)
        worker.postMessage(null)
      })
    } finally {
      worker.terminate()
      URL.revokeObjectURL(url)
    }
  })
}

async function runThreeWindowGate(page: Page) {
  const shm = shmApp()
  const gpu = gpuApp()
  const desktop = await loadDesktopModule(page)
  await launch(page, shm)
  await expectFrames(page, shm)
  const gpuTerminal = await openTerminal(page, desktop)
  await launch(page, gpu)
  await expectFrames(page, gpu)
  const shell = await openTerminal(page, desktop)
  await command(page, 'echo LIVE_THREE_FLOATING', 'LIVE_THREE_FLOATING')

  // Both Wayland windows show their own pixels at the same time.
  const shmCenter = await centerPixel(page, await canvasOf(page, shm))
  const gpuCenter = await centerPixel(page, await canvasOf(page, gpu))
  expect(shmCenter).not.toEqual(gpuCenter)

  if (gpu.animated) {
    // Raise the client by its title first, so the press reaches its surface.
    const id = await windowOf(page, gpu).getAttribute('data-window-id')
    await focusWindow(page, desktop, id!)
    await clickUncovered(page, await canvasOf(page, gpu))
    await expectOutput(page, desktop, gpuTerminal, `WGPU_TRIANGLE_CLICK button=${BTN_LEFT}`)
  }

  for (const mode of [LayoutMode.Scrolling, LayoutMode.Floating]) {
    await swapLayout(page, desktop, mode)
    await expectFrames(page, shm)
    await expectFrames(page, gpu)
    await liveCommand(page, desktop, shell, `LIVE_THREE_${mode.toUpperCase()}`)
  }

  if (gpu.animated) {
    await expectOutput(page, desktop, gpuTerminal, 'WGPU_TRIANGLE_FRAME 60\n', 60_000)
  }
  await closeWindow(page, gpu)
  // The SHM client keeps drawing after its sibling closes.
  await expectFrames(page, shm)
  await closeWindow(page, shm)
  const ended = gpu.animated ? 'WGPU_TRIANGLE_CLOSED' : 'gpu-ended'
  await expectOutput(page, desktop, gpuTerminal, ended)
  await expectPrompt(page, desktop, gpuTerminal)
  await expectPrompt(page, desktop, PRIMARY)
  await expectNoLeaks(page, desktop)
  await liveCommand(page, desktop, shell, 'LIVE_AFTER_CLOSE')
}

test('WebGPU client, SHM client and Ghostty run together across layouts', async ({
  browserName,
  playwright,
  baseURL,
}) => {
  test.setTimeout(300_000)
  let context: BrowserContext | undefined
  try {
    context = await launchWebGpuContext(browserName, playwright, baseURL)
    const page = await context.newPage()
    await start(page)
    test.skip(!(await workerAdapter(page)), `${browserName} offers no WebGPU adapter in Workers`)
    await runThreeWindowGate(page)
  } finally {
    await context?.close()
  }
})
