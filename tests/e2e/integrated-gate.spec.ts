import { expect, type Page } from '@playwright/test'
import { statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { LayoutMode } from '../../src/wm'
import { command, installBinary, sampleCanvasPixel, screen, submit } from './console'
import {
  canvasDigest,
  expectNoWaylandLeaks,
  FIRST_TERMINAL,
  focusWindow,
  hasWorkerWebGpuAdapter,
  openDesktop,
  openTerminalWindow,
  setLayout,
  windowFrame,
} from './desktop'
import { gpuGuest, SOFTWARE_WEBGPU_ARGS } from './gpu-guest'
import { buildWaylandShmGuestWasm } from './wayland-client'
import {
  canvasSelectorOf,
  closeWaylandByTitle,
  expectAnimatedAdvance,
  focusByChord,
  waitNonBlankDigest,
  waylandWindow,
  windowIdOf,
} from './wayland-window'
import { test, withPersistentContext, WorkspaceProfile } from './workspace'

const WESTON_ENV = 'WESTON_SIMPLE_SHM_WASM'
const TRIANGLE_ENV = 'WAFFLE_WGPU_TRIANGLE_WASM'
const PROMPT = /~\n❯$/
const SHM_RED = [0xff, 0x20, 0x10, 0xff]
const GPU_GREEN = [0, 255, 0, 255]
// The triangle's fragment color (0.15, 0.85, 0.65) in an 8-bit target.
const TRIANGLE_FILL = [38, 217, 166, 255]
// The left button's evdev code.
const BTN_LEFT = 272

type Desktop = Awaited<ReturnType<typeof openDesktop>>

/** A pixel a client is known to draw. The default position is the canvas center. */
interface Mark {
  readonly color: readonly number[]
  readonly at?: readonly [x: number, y: number]
}

interface WaylandApp {
  readonly path: string
  readonly title: string
  readonly mark?: Mark
  readonly bytes: () => Promise<Uint8Array>
}

interface Clients {
  readonly rebuilt: boolean
  readonly shm: WaylandApp
  readonly gpu: WaylandApp
}

const standard: Clients = {
  rebuilt: false,
  shm: {
    path: '/home/user/wl-shm',
    title: 'waffle-wat-shm',
    // The guest paints a red patch over its blue first frame after one callback.
    mark: { color: SHM_RED, at: [32, 32] },
    bytes: buildWaylandShmGuestWasm,
  },
  gpu: {
    path: '/home/user/gpu',
    title: 'GPU test',
    mark: { color: GPU_GREEN, at: [32, 32] },
    bytes: () => gpuGuest(),
  },
}

async function openProductionDesktop(page: Page) {
  const desktop = await openDesktop(page)
  await expect(page.getByRole('navigation', { name: 'Taskbar', exact: true })).toBeVisible()
  await expect(page.locator('.wos-wm')).toHaveAttribute('data-wm-mode', LayoutMode.Floating)
  return desktop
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
}

async function markPixel(page: Page, canvas: string, mark: Mark) {
  if (mark.at) return sampleCanvasPixel(page, canvas, mark.at[0], mark.at[1])
  return centerPixel(page, canvas)
}

async function expectFrames(page: Page, app: WaylandApp, animated: boolean) {
  await expect(waylandWindow(page, app.title)).toBeVisible()
  const canvas = await canvasSelectorOf(page, app.title)
  await waitNonBlankDigest(page, canvas)
  const mark = app.mark
  if (mark)
    await expect.poll(async () => near(await markPixel(page, canvas, mark), mark.color)).toBe(true)
  if (animated) await expectAnimatedAdvance(page, canvas)
}

/** Runs a command in a live terminal while Wayland clients keep running. */
async function liveCommand(page: Page, desktop: Desktop, terminal: string, word: string) {
  await focusWindow(page, desktop, terminal)
  await command(page, `echo ${word}`, word)
}

async function expectOutput(
  page: Page,
  desktop: Desktop,
  terminal: string,
  output: string,
  timeout?: number,
) {
  await focusByChord(page, desktop, terminal)
  // screen() trims the last newline. Match a whole marker even when it is the newest line.
  await expect.poll(async () => (await screen(page)).split('\n'), { timeout }).toContain(output)
}

async function expectPrompt(page: Page, desktop: Desktop, terminal: string) {
  await focusByChord(page, desktop, terminal)
  await expect.poll(() => screen(page)).toMatch(PROMPT)
}

async function runShmGate(page: Page, { shm, rebuilt }: Clients) {
  const desktop = await openProductionDesktop(page)
  await launch(page, shm)
  await expectFrames(page, shm, rebuilt)
  const terminal = await openTerminalWindow(page, desktop)
  await command(page, 'echo LIVE_FLOATING', 'LIVE_FLOATING')

  await setLayout(page, desktop, LayoutMode.Scrolling)
  await expectFrames(page, shm, rebuilt)
  await liveCommand(page, desktop, terminal, 'LIVE_SCROLLING')
  await setLayout(page, desktop, LayoutMode.Floating)
  await expectFrames(page, shm, rebuilt)
  await liveCommand(page, desktop, terminal, 'LIVE_FLOATING_AGAIN')

  if (rebuilt) {
    // weston-simple-shm exits on Escape, which proves keyboard input reached the guest.
    const id = await windowIdOf(page, shm.title)
    await focusWindow(page, desktop, id)
    await page.keyboard.press('Escape')
    await expect(windowFrame(page, id)).toHaveCount(0)
    await expect(waylandWindow(page, shm.title)).toHaveCount(0)
    await expectPrompt(page, desktop, FIRST_TERMINAL)
    await setLayout(page, desktop, LayoutMode.Scrolling)
    await launch(page, shm)
    await expectFrames(page, shm, rebuilt)
  }
  await closeWaylandByTitle(page, shm.title, desktop)
  await expectPrompt(page, desktop, FIRST_TERMINAL)
  await expectNoWaylandLeaks(page, desktop)
  await command(page, 'pwd', '/home/user')
}

async function runThreeWindowGate(page: Page, desktop: Desktop, { shm, gpu, rebuilt }: Clients) {
  await launch(page, shm)
  await expectFrames(page, shm, rebuilt)
  const gpuTerminal = await openTerminalWindow(page, desktop)
  await launch(page, gpu)
  await expectFrames(page, gpu, rebuilt)
  const shell = await openTerminalWindow(page, desktop)
  await command(page, 'echo LIVE_THREE_FLOATING', 'LIVE_THREE_FLOATING')

  // Both Wayland windows show their own pixels at the same time.
  const shmCenter = await centerPixel(page, await canvasSelectorOf(page, shm.title))
  const gpuCanvas = await canvasSelectorOf(page, gpu.title)
  const gpuCenter = await centerPixel(page, gpuCanvas)
  expect(shmCenter).not.toEqual(gpuCenter)

  if (rebuilt) {
    await focusByChord(page, desktop, await windowIdOf(page, gpu.title))
    await page.locator(gpuCanvas).click()
    await expectOutput(page, desktop, gpuTerminal, `WGPU_TRIANGLE_CLICK button=${BTN_LEFT}`)
  }

  for (const mode of [LayoutMode.Scrolling, LayoutMode.Floating]) {
    await setLayout(page, desktop, mode)
    await expectFrames(page, shm, rebuilt)
    await expectFrames(page, gpu, rebuilt)
    await liveCommand(page, desktop, shell, `LIVE_THREE_${mode.toUpperCase()}`)
  }

  if (rebuilt) {
    await expectOutput(page, desktop, gpuTerminal, 'WGPU_TRIANGLE_FRAME 60', 60_000)
  }
  await closeWaylandByTitle(page, gpu.title, desktop)
  // The SHM client keeps drawing after its sibling closes.
  await expectFrames(page, shm, rebuilt)
  await closeWaylandByTitle(page, shm.title, desktop)
  const ended = rebuilt ? 'WGPU_TRIANGLE_CLOSED' : 'gpu-ended'
  await expectOutput(page, desktop, gpuTerminal, ended)
  await expectPrompt(page, desktop, gpuTerminal)
  await expectPrompt(page, desktop, FIRST_TERMINAL)
  await expectNoWaylandLeaks(page, desktop)
  await liveCommand(page, desktop, shell, 'LIVE_AFTER_CLOSE')
}

function registerGates(clients: Clients) {
  test('SHM client and Ghostty run together across floating and scrolling layouts', async ({
    page,
  }) => {
    test.setTimeout(240_000)
    await runShmGate(page, clients)
  })

  test('WebGPU client, SHM client and Ghostty run together across layouts', async ({
    browserName,
    playwright,
    baseURL,
  }) => {
    test.setTimeout(300_000)
    const args = browserName === 'chromium' ? SOFTWARE_WEBGPU_ARGS : []
    await withPersistentContext(
      playwright[browserName],
      { baseURL, args },
      async (context) => {
        const page = await context.newPage()
        const desktop = await openProductionDesktop(page)
        const adapter = await hasWorkerWebGpuAdapter(page)
        const unavailable = `${browserName} offers no WebGPU adapter in Workers`
        if (clients.rebuilt) expect(adapter, unavailable).toBe(true)
        else test.skip(!adapter, unavailable)
        await runThreeWindowGate(page, desktop, clients)
      },
      WorkspaceProfile.Warm,
    )
  })
}

function requireClientPair(weston: string, triangle: string) {
  if (!weston || !triangle)
    throw new Error(`Set both ${WESTON_ENV} and ${TRIANGLE_ENV} for client qualification`)
  for (const path of [weston, triangle]) {
    if (!statSync(path, { throwIfNoEntry: false })?.isFile())
      throw new Error(`Missing client binary: ${path}`)
  }
}

test.describe('Standard Wasm guests', () => registerGates(standard))

// Validate only the opt-in group so an incomplete pair never suppresses the standard tests.
if (process.env[WESTON_ENV] !== undefined || process.env[TRIANGLE_ENV] !== undefined) {
  test.describe('Rebuilt Weston simple-shm and WebGPU triangle qualification', () => {
    const weston = process.env[WESTON_ENV] ?? ''
    const triangle = process.env[TRIANGLE_ENV] ?? ''
    test.beforeAll(() => requireClientPair(weston, triangle))
    registerGates({
      rebuilt: true,
      shm: {
        path: '/home/user/weston-simple-shm',
        title: 'simple-shm',
        bytes: () => readFile(weston),
      },
      gpu: {
        path: '/home/user/hello-triangle',
        title: 'waffle-wgpu-triangle',
        mark: { color: TRIANGLE_FILL },
        bytes: () => readFile(triangle),
      },
    })
  })
}
