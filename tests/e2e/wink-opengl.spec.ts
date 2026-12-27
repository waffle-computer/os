import { expect, type Page } from '@playwright/test'
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { sha256Hex } from '../../scripts/release-pin'
import { LayoutMode, type LayoutModeValue } from '../../src/wm'
import {
  command,
  installBinary,
  runShellCapture,
  sampleCanvasPixel,
  screen,
  submit,
} from './console'
import {
  canvasDigest,
  clickUncovered,
  expectNoWaylandLeaks,
  FIRST_TERMINAL,
  focusWindow,
  hasWorkerWebGpuAdapter,
  isGpuReplayUrl,
  loadDesktopModule,
  openDesktop,
  openTerminalWindow,
  type CanvasDigest,
} from './desktop'
import { SOFTWARE_WEBGPU_ARGS } from './gpu-guest'
import { buildWaylandShmGuestWasm } from './wayland-client'
import { current, test, withPersistentContext, WorkspaceProfile } from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })

const ENV_SDL3_STUDIO = 'SDL3_GL_STUDIO_WASM'
const ENV_WINK_GEARS = 'WINK_GEARS_WASM'
const ENV_WINK_GL33_SCENE = 'WINK_GL33_SCENE_WASM'
const ENV_WESTON_SHM = 'WESTON_SIMPLE_SHM_WASM'

const PROMPT_PATTERN = /~ \$$/
const SHM_RED = [0xff, 0x20, 0x10, 0xff] as const
const MIN_NON_BLACK_PIXELS = 100
const MAX_CLIENT_BYTES = 64 * 1024 * 1024
const WEBGPU_UNAVAILABLE_DIAGNOSTIC =
  /(?:wink:\s*adapter request failed:\s*(?:No adapter available|GPU connection (?:unavailable|closed))|wink_init failed:\s*no WebGPU adapter or device|(?:missing|no)\s+waffle_webgpu_manager_v1\s+global|waffle_webgpu_manager_v1\s+(?:global\s+)?(?:missing|unavailable|not advertised))/i

const Client = {
  Sdl3Studio: '/home/user/sdl3-gl-studio',
  WinkGears: '/home/user/wink-gears',
  WinkScene: '/home/user/wink-gl33-scene',
  WestonShm: '/home/user/weston-simple-shm',
  BuiltInShm: '/home/user/shm',
} as const

const WindowTitle = {
  StudioViewport: 'Wink 3D Viewport',
  StudioMonitor: 'Wink Shader Monitor',
  WinkGears: 'Waffle Wink Gears (GLES 3.0)',
  WinkScene: 'Waffle Wink GL 3.2 Core Scene + Picking',
  WestonShm: 'simple-shm',
  BuiltInShm: 'waffle-wat-shm',
} as const

const STUDIO_VIEWPORT = { width: 1280, height: 800 } as const
const RETINA_VIEWPORT = { width: 1440, height: 900 } as const
const RETINA_SCALE_FACTOR = 2
const RETINA_STUDIO_VIEWPORT_PX = { width: 640, height: 480 } as const
const RETINA_STUDIO_MONITOR_PX = { width: 480, height: 480 } as const
const FRAME_POLL_TIMEOUT_MS = 60_000
const OUTPUT_POLL_TIMEOUT_MS = 60_000

type Desktop = Awaited<ReturnType<typeof loadDesktopModule>>

interface GraphicsBinaries {
  readonly studio?: string
  readonly gears?: string
  readonly scene?: string
  readonly weston?: string
}

function optionalBinaryPath(envName: string): string | undefined {
  const value = process.env[envName]
  if (!value) return undefined
  if (!existsSync(value)) throw new Error(`${envName} points to a missing binary: ${value}`)
  return value
}

function trackRequests(page: Page, match: (url: string) => boolean): string[] {
  const hits: string[] = []
  page.on('request', (request) => {
    if (match(request.url())) hits.push(request.url())
  })
  return hits
}

async function installCompiledClient(page: Page, path: string, source: string) {
  const info = await stat(source)
  if (!info.isFile() || info.size > MAX_CLIENT_BYTES) throw new Error(`Invalid client: ${source}`)
  const bytes = await readFile(source)
  if (bytes.length !== info.size || !WebAssembly.validate(bytes)) {
    throw new Error(`Invalid WebAssembly client: ${source}`)
  }
  await installBinary(page, path, bytes)
  const owner = await current(page)
  const digest = await owner.evaluate(async ({ runtime }, file) => {
    const data = await runtime.filesystem.readFile(file)
    if (!data) throw new Error(`Missing client: ${file}`)
    return new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(data)))
  }, path)
  expect(Buffer.from(digest).toString('hex')).toBe(sha256Hex(bytes))
}

async function installOpenGlClients(page: Page, { studio, gears, scene }: GraphicsBinaries) {
  if (studio) await installCompiledClient(page, Client.Sdl3Studio, studio)
  if (gears) await installCompiledClient(page, Client.WinkGears, gears)
  if (scene) await installCompiledClient(page, Client.WinkScene, scene)
}

async function installShmClient(page: Page, weston?: string) {
  if (weston) return installCompiledClient(page, Client.WestonShm, weston)
  await installBinary(page, Client.BuiltInShm, await buildWaylandShmGuestWasm())
}

async function launchStudioWindows(page: Page): Promise<void> {
  await submit(page, Client.Sdl3Studio)
  await expect(waylandWindow(page, WindowTitle.StudioViewport)).toBeVisible({
    timeout: FRAME_POLL_TIMEOUT_MS,
  })
  await expect(waylandWindow(page, WindowTitle.StudioMonitor)).toBeVisible({
    timeout: FRAME_POLL_TIMEOUT_MS,
  })
}

function waylandWindow(page: Page, title: string) {
  return page.locator('.wayland-window', {
    has: page.locator('.wayland-title', { hasText: title }),
  })
}

async function windowIdOf(page: Page, title: string): Promise<string> {
  const id = await waylandWindow(page, title).getAttribute('data-window-id')
  expect(id).toBeTruthy()
  return id!
}

async function canvasSelectorOf(page: Page, title: string): Promise<string> {
  const id = await windowIdOf(page, title)
  return `.wayland-window[data-window-id="${id}"] .wayland-canvas`
}

async function waitNonBlankDigest(page: Page, canvasSelector: string): Promise<CanvasDigest> {
  let latest: CanvasDigest = { width: 0, height: 0, nonBlack: 0, hash: 0 }
  await expect
    .poll(
      async () => {
        const digest = await canvasDigest(page, canvasSelector)
        if (digest.nonBlack <= MIN_NON_BLACK_PIXELS) return false
        latest = digest
        return true
      },
      { timeout: FRAME_POLL_TIMEOUT_MS },
    )
    .toBe(true)
  return latest
}

async function waitNonBlankHash(page: Page, canvasSelector: string): Promise<number> {
  return (await waitNonBlankDigest(page, canvasSelector)).hash
}

async function waitResizedNonBlankDigest(
  page: Page,
  canvasSelector: string,
  previous: CanvasDigest,
): Promise<CanvasDigest> {
  let latest = previous
  await expect
    .poll(
      async () => {
        const digest = await canvasDigest(page, canvasSelector)
        if (digest.nonBlack <= MIN_NON_BLACK_PIXELS) return false
        if (digest.width === previous.width && digest.height === previous.height) return false
        latest = digest
        return true
      },
      { timeout: FRAME_POLL_TIMEOUT_MS },
    )
    .toBe(true)
  return latest
}

async function waitStableDifferentHash(
  page: Page,
  canvasSelector: string,
  baseline: CanvasDigest,
): Promise<CanvasDigest> {
  let latest = baseline
  await expect
    .poll(
      async () => {
        const digest = await canvasDigest(page, canvasSelector)
        if (digest.nonBlack <= MIN_NON_BLACK_PIXELS) return false
        if (digest.width !== baseline.width || digest.height !== baseline.height) return false
        if (digest.hash === baseline.hash) return false
        latest = digest
        return true
      },
      { timeout: FRAME_POLL_TIMEOUT_MS },
    )
    .toBe(true)
  return latest
}

async function expectAnimatedAdvance(page: Page, canvasSelector: string): Promise<number> {
  let baseline = await waitNonBlankDigest(page, canvasSelector)
  let after = baseline.hash
  await expect
    .poll(
      async () => {
        const digest = await canvasDigest(page, canvasSelector)
        if (digest.nonBlack <= MIN_NON_BLACK_PIXELS) return false
        if (digest.width !== baseline.width || digest.height !== baseline.height) {
          baseline = digest
          return false
        }
        if (digest.hash === baseline.hash) return false
        after = digest.hash
        return true
      },
      { timeout: FRAME_POLL_TIMEOUT_MS },
    )
    .toBe(true)
  return after
}

async function focusByChord(page: Page, desktop: Desktop, targetId: string): Promise<void> {
  const snapshot = await desktop.evaluate((d) => d.desktopSnapshot())
  if (snapshot.focusedId === targetId) return
  for (let i = 0; i < snapshot.windowIds.length; i++) {
    await page.keyboard.press('Alt+Shift+L')
    const current = await desktop.evaluate((d) => d.desktopSnapshot().focusedId)
    if (current === targetId) return
  }
  throw new Error(`Could not focus window ${targetId} via Alt+Shift+L`)
}

async function waitTerminalContains(
  page: Page,
  desktop: Desktop,
  terminalId: string,
  expected: string,
): Promise<void> {
  await focusByChord(page, desktop, terminalId)
  await expect.poll(() => screen(page), { timeout: OUTPUT_POLL_TIMEOUT_MS }).toContain(expected)
}

async function waitTerminalPrompt(page: Page, desktop: Desktop, terminalId: string): Promise<void> {
  await focusByChord(page, desktop, terminalId)
  await expect.poll(() => screen(page), { timeout: OUTPUT_POLL_TIMEOUT_MS }).toMatch(PROMPT_PATTERN)
}

async function closeWaylandByTitle(page: Page, title: string, desktop?: Desktop): Promise<void> {
  const id = await windowIdOf(page, title)
  if (desktop) await focusByChord(page, desktop, id)
  await clickUncovered(page, `.wayland-window[data-window-id="${id}"] .wayland-close`)
  await expect(waylandWindow(page, title)).toHaveCount(0, { timeout: FRAME_POLL_TIMEOUT_MS })
}

async function switchDesktopLayout(
  page: Page,
  desktop: Desktop,
  mode: LayoutModeValue,
): Promise<void> {
  await desktop.evaluate((d, nextMode) => d.setLayoutMode(nextMode), mode)
  await expect(page.locator(`.wos-wm-${mode}`)).toBeVisible()
}

function setCanvasTokensInPage(sels: readonly string[]): void {
  for (let i = 0; i < sels.length; i++) {
    const el = document.querySelector<HTMLCanvasElement>(sels[i]!)
    if (!el) throw new Error(`Missing canvas for token: ${sels[i]}`)
    el.dataset.w4bToken = `canvas-${i}`
  }
}

async function markCanvasTokens(page: Page, selectors: readonly string[]): Promise<void> {
  await page.evaluate(setCanvasTokensInPage, selectors)
}

async function readCanvasTokens(
  page: Page,
  selectors: readonly string[],
): Promise<readonly (string | null)[]> {
  return page.evaluate((sels) => {
    return sels.map((sel) => {
      const el = document.querySelector<HTMLCanvasElement>(sel)
      return el?.dataset.w4bToken ?? null
    })
  }, selectors)
}

async function dragOrbitViewport(page: Page, canvasSelector: string): Promise<void> {
  const box = await page.locator(canvasSelector).boundingBox()
  expect(box).not.toBeNull()
  const cx = box!.x + box!.width / 2
  const cy = box!.y + box!.height / 2
  await page.mouse.move(cx - 48, cy - 16)
  await page.mouse.down()
  await page.mouse.move(cx + 56, cy + 28, { steps: 6 })
  await page.mouse.up()
}

async function clickCenterViewport(page: Page, canvasSelector: string): Promise<void> {
  const box = await page.locator(canvasSelector).boundingBox()
  expect(box).not.toBeNull()
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2)
}

test('a missing command and explicit SHM launches fetch neither preview programs nor GPU replay', async ({
  page,
}) => {
  test.setTimeout(180_000)
  const replayRequests = trackRequests(page, isGpuReplayUrl)
  const previewRequests = trackRequests(page, (url) => new URL(url).pathname.startsWith('/demos/'))
  const desktop = await openDesktop(page)
  expect(await screen(page)).not.toMatch(/[▀▄█]|⑂ main/)
  await command(page, 'echo W4B_IDLE_OK', 'W4B_IDLE_OK')
  await command(page, 'pwd', '/home/user')
  await command(page, 'echo "$PATH"', '/usr/bin:/bin:/sbin')

  await installShmClient(page)
  // A file in the current directory is executable only by explicit path on the default PATH.
  const missing = await runShellCapture(page, 'shm')
  expect(missing.code).toBe(127)
  expect(missing.stderr).toContain('shm: command not found')
  const owner = await current(page)
  for (const path of ['/run/waffle-demos', '/var/cache/waffle-demos']) {
    expect(await owner.evaluate((s, name) => s.runtime.filesystem.stat(name), path)).toBeUndefined()
  }
  expect(previewRequests).toEqual([])
  expect(replayRequests).toEqual([])

  for (const path of ['./shm', Client.BuiltInShm]) {
    await submit(page, path)
    await expect(waylandWindow(page, WindowTitle.BuiltInShm)).toBeVisible()
    const canvas = await canvasSelectorOf(page, WindowTitle.BuiltInShm)
    await expect.poll(() => sampleCanvasPixel(page, canvas, 32, 32)).toEqual([...SHM_RED])
    await closeWaylandByTitle(page, WindowTitle.BuiltInShm)
    await expect.poll(() => screen(page)).toMatch(PROMPT_PATTERN)
    await expectNoWaylandLeaks(page, desktop)
    expect(replayRequests).toEqual([])
    expect(previewRequests).toEqual([])
  }
})

async function verifyLayoutPass(
  page: Page,
  desktop: Desktop,
  mode: LayoutModeValue,
  canvases: {
    readonly win1: string
    readonly win2: string
    readonly gears: string
    readonly shm: string
  },
  shellTerm: string,
  marker: string,
  shmAnimated: boolean,
): Promise<void> {
  await switchDesktopLayout(page, desktop, mode)
  await expectAnimatedAdvance(page, canvases.win1)
  await expectAnimatedAdvance(page, canvases.win2)
  await waitNonBlankDigest(page, canvases.gears)
  if (shmAnimated) await expectAnimatedAdvance(page, canvases.shm)
  await focusWindow(page, desktop, shellTerm)
  await command(page, `echo ${marker}`, marker)
}

async function exerciseLayoutSwaps(
  page: Page,
  desktop: Desktop,
  canvases: {
    readonly win1: string
    readonly win2: string
    readonly gears: string
    readonly shm: string
  },
  shellTerm: string,
  shmAnimated: boolean,
): Promise<void> {
  const tracked = [canvases.win1, canvases.win2, canvases.gears, canvases.shm]
  await markCanvasTokens(page, tracked)
  const expectedTokens = tracked.map((_, index) => `canvas-${index}`)

  // wink-gears advances its rotation angle on configure/resize events; visit Scrolling -> Tiling ->
  // Scrolling so we verify a rotated gears frame at identical Scrolling dimensions (not a resize).
  const gearsFloating = await waitNonBlankDigest(page, canvases.gears)

  await verifyLayoutPass(
    page,
    desktop,
    LayoutMode.Scrolling,
    canvases,
    shellTerm,
    'W4B_SCROLLING',
    shmAnimated,
  )
  const gearsScrolling = await waitResizedNonBlankDigest(page, canvases.gears, gearsFloating)

  await verifyLayoutPass(
    page,
    desktop,
    LayoutMode.Tiling,
    canvases,
    shellTerm,
    'W4B_TILING',
    shmAnimated,
  )
  await waitResizedNonBlankDigest(page, canvases.gears, gearsScrolling)

  await switchDesktopLayout(page, desktop, LayoutMode.Scrolling)
  await waitStableDifferentHash(page, canvases.gears, gearsScrolling)

  await verifyLayoutPass(
    page,
    desktop,
    LayoutMode.Floating,
    canvases,
    shellTerm,
    'W4B_FLOATING',
    false,
  )
  expect(await readCanvasTokens(page, tracked)).toEqual(expectedTokens)
}

async function exerciseStudioInput(
  page: Page,
  desktop: Desktop,
  win1Canvas: string,
): Promise<void> {
  const win1Id = await windowIdOf(page, WindowTitle.StudioViewport)
  // Focus Window 1 once and keep it focused through keyboard, orbit drag, reset, and click-pick.
  // While a Wayland window is focused, `screen(page)` reads primary terminal-1 without stealing focus.
  // A terminal in front may cover its whole title bar, so reach it by key.
  await focusByChord(page, desktop, win1Id)
  await page.keyboard.press('Space')
  await expect
    .poll(() => screen(page), { timeout: OUTPUT_POLL_TIMEOUT_MS })
    .toContain('SDL3_KEY action=toggle_spin paused=1')

  const beforeOrbit = await waitNonBlankHash(page, win1Canvas)
  await dragOrbitViewport(page, win1Canvas)
  await expect
    .poll(() => screen(page), { timeout: OUTPUT_POLL_TIMEOUT_MS })
    .toContain('SDL3_ORBIT window=1')
  await expect
    .poll(async () => (await canvasDigest(page, win1Canvas)).hash, {
      timeout: FRAME_POLL_TIMEOUT_MS,
    })
    .not.toBe(beforeOrbit)

  // Reset camera so the cube returns to viewport center before GL_R32UI click-picking.
  await page.keyboard.press('r')
  await expect
    .poll(() => screen(page), { timeout: OUTPUT_POLL_TIMEOUT_MS })
    .toContain('SDL3_KEY action=reset_camera')

  const beforePick = await waitNonBlankHash(page, win1Canvas)
  await clickCenterViewport(page, win1Canvas)
  await expect
    .poll(() => screen(page), { timeout: OUTPUT_POLL_TIMEOUT_MS })
    .toContain('SDL3_PICK window=1 obj=1')
  await expect
    .poll(async () => (await canvasDigest(page, win1Canvas)).hash, {
      timeout: FRAME_POLL_TIMEOUT_MS,
    })
    .not.toBe(beforePick)

  // Resume animation and verify frames advance again.
  await page.keyboard.press('Space')
  await expect
    .poll(() => screen(page), { timeout: OUTPUT_POLL_TIMEOUT_MS })
    .toContain('SDL3_KEY action=toggle_spin paused=0')
  await expectAnimatedAdvance(page, win1Canvas)
}

async function runRealOpenGlMultiWindowGate(
  page: Page,
  binaries: {
    readonly studio: string
    readonly gears: string
    readonly scene?: string
    readonly weston?: string
  },
): Promise<void> {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))

  const shmCommand = binaries.weston ? Client.WestonShm : Client.BuiltInShm
  const shmTitle = binaries.weston ? WindowTitle.WestonShm : WindowTitle.BuiltInShm
  const shmAnimated = Boolean(binaries.weston)
  const replayRequests = trackRequests(page, isGpuReplayUrl)

  await expect.poll(() => screen(page)).toMatch(PROMPT_PATTERN)
  await command(page, 'echo W4B_BOOT_OK', 'W4B_BOOT_OK')
  expect(replayRequests).toEqual([])
  expect(await hasWorkerWebGpuAdapter(page)).toBe(true)

  const desktop = await loadDesktopModule(page)

  await installOpenGlClients(page, binaries)
  await installShmClient(page, binaries.weston)

  // Launch SDL3 multi-window GL studio (2 shared-context GL windows).
  await launchStudioWindows(page)
  await waitTerminalContains(page, desktop, FIRST_TERMINAL, 'SDL3_READY')
  expect(replayRequests.length).toBeGreaterThan(0)

  // Launch wink-gears concurrently in terminal 2.
  const gearsTerm = await openTerminalWindow(page, desktop)
  await submit(page, Client.WinkGears)
  await expect(waylandWindow(page, WindowTitle.WinkGears)).toBeVisible({
    timeout: FRAME_POLL_TIMEOUT_MS,
  })
  await waitTerminalContains(page, desktop, gearsTerm, 'GEARS_FRAME 1')

  // Launch SHM client concurrently in terminal 3.
  const shmTerm = await openTerminalWindow(page, desktop)
  await submit(page, shmCommand)
  await expect(waylandWindow(page, shmTitle)).toBeVisible({ timeout: FRAME_POLL_TIMEOUT_MS })

  // Keep a 4th interactive Ghostty shell live concurrently.
  const shellTerm = await openTerminalWindow(page, desktop)
  await command(page, 'echo W4B_CONCURRENT_OK', 'W4B_CONCURRENT_OK')

  const win1Canvas = await canvasSelectorOf(page, WindowTitle.StudioViewport)
  const win2Canvas = await canvasSelectorOf(page, WindowTitle.StudioMonitor)
  const gearsCanvas = await canvasSelectorOf(page, WindowTitle.WinkGears)
  const shmCanvas = await canvasSelectorOf(page, shmTitle)

  // Verify independent non-blank pixels (and stable-dimension animation on continuous GL clients).
  const h1 = await expectAnimatedAdvance(page, win1Canvas)
  const h2 = await expectAnimatedAdvance(page, win2Canvas)
  const hGears = await waitNonBlankHash(page, gearsCanvas)
  if (shmAnimated) await expectAnimatedAdvance(page, shmCanvas)
  else await expect.poll(() => sampleCanvasPixel(page, shmCanvas, 32, 32)).toEqual([...SHM_RED])
  expect(h1).not.toBe(h2)
  expect(h1).not.toBe(hGears)
  expect(h2).not.toBe(hGears)

  await exerciseLayoutSwaps(
    page,
    desktop,
    { win1: win1Canvas, win2: win2Canvas, gears: gearsCanvas, shm: shmCanvas },
    shellTerm,
    shmAnimated,
  )
  await waitTerminalContains(page, desktop, FIRST_TERMINAL, 'SDL3_RESIZE window=1')
  await waitTerminalContains(page, desktop, gearsTerm, 'GEARS_FRAME 4')

  await exerciseStudioInput(page, desktop, win1Canvas)

  // Close Studio Window 1 while Studio Window 2, wink-gears, and SHM stay live & animating.
  await closeWaylandByTitle(page, WindowTitle.StudioViewport, desktop)
  await waitTerminalContains(page, desktop, FIRST_TERMINAL, 'SDL3_WINDOW_CLOSED window=1')
  await expectAnimatedAdvance(page, win2Canvas)
  await waitNonBlankHash(page, gearsCanvas)

  // Close Studio Window 2 -> clean exit with zero WebGPU errors.
  await closeWaylandByTitle(page, WindowTitle.StudioMonitor, desktop)
  await waitTerminalContains(
    page,
    desktop,
    FIRST_TERMINAL,
    'SDL3_STUDIO_OK webgpu_errors=0 device_lost=0',
  )
  await waitTerminalPrompt(page, desktop, FIRST_TERMINAL)

  // Close wink-gears and SHM cleanly.
  await closeWaylandByTitle(page, WindowTitle.WinkGears, desktop)
  await waitTerminalContains(page, desktop, gearsTerm, 'GEARS_OK')
  await waitTerminalContains(page, desktop, gearsTerm, 'webgpu_errors=0 device_lost=0')
  await waitTerminalPrompt(page, desktop, gearsTerm)

  await closeWaylandByTitle(page, shmTitle, desktop)
  await waitTerminalPrompt(page, desktop, shmTerm)
  await expectNoWaylandLeaks(page, desktop)

  // Reopen lifecycle: launch sdl3-gl-studio a second time and close cleanly.
  await focusWindow(page, desktop, FIRST_TERMINAL)
  await launchStudioWindows(page)
  await expectAnimatedAdvance(page, await canvasSelectorOf(page, WindowTitle.StudioViewport))
  await expectAnimatedAdvance(page, await canvasSelectorOf(page, WindowTitle.StudioMonitor))
  await closeWaylandByTitle(page, WindowTitle.StudioViewport, desktop)
  await closeWaylandByTitle(page, WindowTitle.StudioMonitor, desktop)
  await waitTerminalPrompt(page, desktop, FIRST_TERMINAL)
  await expectNoWaylandLeaks(page, desktop)

  // Optional wink-gl33-scene OpenGL 3.2 Core FBO + GL_R32UI picking verification.
  if (binaries.scene) {
    await focusWindow(page, desktop, FIRST_TERMINAL)
    await submit(page, Client.WinkScene)
    await expect(waylandWindow(page, WindowTitle.WinkScene)).toBeVisible({
      timeout: FRAME_POLL_TIMEOUT_MS,
    })
    await waitNonBlankHash(page, await canvasSelectorOf(page, WindowTitle.WinkScene))
    await waitTerminalContains(
      page,
      desktop,
      FIRST_TERMINAL,
      'SCENE_PICK_OK obj1=101 obj2=202 bg=0',
    )
    await closeWaylandByTitle(page, WindowTitle.WinkScene, desktop)
    await waitTerminalContains(
      page,
      desktop,
      FIRST_TERMINAL,
      'SCENE_OK webgpu_errors=0 device_lost=0',
    )
    await waitTerminalPrompt(page, desktop, FIRST_TERMINAL)
    await expectNoWaylandLeaks(page, desktop)
  }

  expect(pageErrors).toEqual([])
}

async function verifyRetinaStudio(page: Page, desktop: Desktop): Promise<void> {
  await focusWindow(page, desktop, FIRST_TERMINAL)
  await launchStudioWindows(page)
  await waitTerminalContains(page, desktop, FIRST_TERMINAL, 'SDL3_READY')
  await waitTerminalContains(page, desktop, FIRST_TERMINAL, 'scale=2.00')

  const win1Canvas = await canvasSelectorOf(page, WindowTitle.StudioViewport)
  const win2Canvas = await canvasSelectorOf(page, WindowTitle.StudioMonitor)
  const win1Digest = await waitNonBlankDigest(page, win1Canvas)
  const win2Digest = await waitNonBlankDigest(page, win2Canvas)
  expect({ width: win1Digest.width, height: win1Digest.height }).toEqual(RETINA_STUDIO_VIEWPORT_PX)
  expect({ width: win2Digest.width, height: win2Digest.height }).toEqual(RETINA_STUDIO_MONITOR_PX)

  await expectAnimatedAdvance(page, win1Canvas)
  await expectAnimatedAdvance(page, win2Canvas)
  for (const mode of [LayoutMode.Scrolling, LayoutMode.Tiling, LayoutMode.Floating]) {
    await switchDesktopLayout(page, desktop, mode)
    await expectAnimatedAdvance(page, win1Canvas)
    await expectAnimatedAdvance(page, win2Canvas)
  }

  await exerciseStudioInput(page, desktop, win1Canvas)
  await closeWaylandByTitle(page, WindowTitle.StudioViewport, desktop)
  await closeWaylandByTitle(page, WindowTitle.StudioMonitor, desktop)
  await waitTerminalContains(
    page,
    desktop,
    FIRST_TERMINAL,
    'SDL3_STUDIO_OK webgpu_errors=0 device_lost=0',
  )
  await waitTerminalPrompt(page, desktop, FIRST_TERMINAL)
  await expectNoWaylandLeaks(page, desktop)
}

async function verifyRetinaGears(page: Page, desktop: Desktop): Promise<void> {
  await focusWindow(page, desktop, FIRST_TERMINAL)
  await submit(page, Client.WinkGears)
  await expect(waylandWindow(page, WindowTitle.WinkGears)).toBeVisible({
    timeout: FRAME_POLL_TIMEOUT_MS,
  })
  const gearsCanvas = await canvasSelectorOf(page, WindowTitle.WinkGears)
  const initial = await waitNonBlankDigest(page, gearsCanvas)
  await switchDesktopLayout(page, desktop, LayoutMode.Scrolling)
  const scrolling = await waitResizedNonBlankDigest(page, gearsCanvas, initial)
  await switchDesktopLayout(page, desktop, LayoutMode.Tiling)
  await waitResizedNonBlankDigest(page, gearsCanvas, scrolling)
  await switchDesktopLayout(page, desktop, LayoutMode.Floating)
  await waitNonBlankDigest(page, gearsCanvas)

  await closeWaylandByTitle(page, WindowTitle.WinkGears, desktop)
  await focusByChord(page, desktop, FIRST_TERMINAL)
  // The verdict line alone: the command above it may have scrolled out of the window.
  await expect
    .poll(() => screen(page), { timeout: OUTPUT_POLL_TIMEOUT_MS })
    .toMatch(/GEARS_OK frames=\d+ webgpu_errors=0 device_lost=0/)
  await waitTerminalPrompt(page, desktop, FIRST_TERMINAL)
  await expectNoWaylandLeaks(page, desktop)
}

async function verifyRetinaScene(page: Page, desktop: Desktop): Promise<void> {
  await focusWindow(page, desktop, FIRST_TERMINAL)
  await submit(page, Client.WinkScene)
  await expect(waylandWindow(page, WindowTitle.WinkScene)).toBeVisible({
    timeout: FRAME_POLL_TIMEOUT_MS,
  })
  const sceneCanvas = await canvasSelectorOf(page, WindowTitle.WinkScene)
  await waitNonBlankDigest(page, sceneCanvas)
  await waitTerminalContains(page, desktop, FIRST_TERMINAL, 'SCENE_PICK_OK obj1=101 obj2=202 bg=0')
  await markCanvasTokens(page, [sceneCanvas])
  for (const mode of [LayoutMode.Scrolling, LayoutMode.Tiling, LayoutMode.Floating]) {
    await switchDesktopLayout(page, desktop, mode)
    await waitNonBlankDigest(page, sceneCanvas)
  }
  expect(await readCanvasTokens(page, [sceneCanvas])).toEqual(['canvas-0'])

  await closeWaylandByTitle(page, WindowTitle.WinkScene, desktop)
  await waitTerminalContains(
    page,
    desktop,
    FIRST_TERMINAL,
    'SCENE_OK webgpu_errors=0 device_lost=0',
  )
  await waitTerminalPrompt(page, desktop, FIRST_TERMINAL)
  await expectNoWaylandLeaks(page, desktop)
}

async function runRetinaOpenGlGate(page: Page, binaries: GraphicsBinaries): Promise<void> {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))

  expect(await page.evaluate(() => window.devicePixelRatio)).toBe(RETINA_SCALE_FACTOR)
  await expect.poll(() => screen(page)).toMatch(PROMPT_PATTERN)
  expect(await hasWorkerWebGpuAdapter(page)).toBe(true)

  const desktop = await loadDesktopModule(page)
  await installOpenGlClients(page, binaries)
  await verifyRetinaStudio(page, desktop)
  await verifyRetinaGears(page, desktop)
  if (binaries.scene) await verifyRetinaScene(page, desktop)
  expect(pageErrors).toEqual([])
}

test.describe('Chromium software WebGPU multi-window OpenGL/SDL3 gate', () => {
  test.skip(
    ({ browserName }) => browserName !== 'chromium',
    'WebGPU worker adapter gate is Chromium-only',
  )

  test('runs sdl3-gl-studio, wink-gears, SHM and Ghostty concurrently across all layouts with input and reopen lifecycle', async ({
    playwright,
    baseURL,
  }) => {
    const studio = optionalBinaryPath(ENV_SDL3_STUDIO)
    const gears = optionalBinaryPath(ENV_WINK_GEARS)
    test.skip(
      !studio || !gears,
      `Set ${ENV_SDL3_STUDIO} and ${ENV_WINK_GEARS} to run the real OpenGL/SDL3 browser gate`,
    )
    const scene = optionalBinaryPath(ENV_WINK_GL33_SCENE)
    const weston = optionalBinaryPath(ENV_WESTON_SHM)

    test.setTimeout(360_000)
    await withPersistentContext(
      playwright.chromium,
      { baseURL, viewport: STUDIO_VIEWPORT, args: SOFTWARE_WEBGPU_ARGS },
      async (context) => {
        const page = await context.newPage()
        await openDesktop(page)
        await runRealOpenGlMultiWindowGate(page, { studio: studio!, gears: gears!, scene, weston })
      },
    )
  })

  test('runs sdl3-gl-studio, wink-gears, and wink-gl33-scene cleanly at Retina deviceScaleFactor=2', async ({
    playwright,
    baseURL,
  }) => {
    const studio = optionalBinaryPath(ENV_SDL3_STUDIO)
    const gears = optionalBinaryPath(ENV_WINK_GEARS)
    test.skip(
      !studio || !gears,
      `Set ${ENV_SDL3_STUDIO} and ${ENV_WINK_GEARS} to run the real OpenGL/SDL3 browser gate`,
    )
    const scene = optionalBinaryPath(ENV_WINK_GL33_SCENE)

    test.setTimeout(360_000)
    await withPersistentContext(
      playwright.chromium,
      {
        baseURL,
        viewport: RETINA_VIEWPORT,
        deviceScaleFactor: RETINA_SCALE_FACTOR,
        args: SOFTWARE_WEBGPU_ARGS,
      },
      async (context) => {
        const page = await context.newPage()
        await openDesktop(page)
        await runRetinaOpenGlGate(page, { studio, gears, scene })
      },
    )
  })
})

function outputAfterCommand(text: string, cmd: string): string {
  const marker = `~ $ ${cmd}`
  const index = text.lastIndexOf(marker)
  if (index < 0) return ''
  return text.slice(index + marker.length)
}

async function expectWebGpuUnavailableExit(
  page: Page,
  cmd: string,
  requiredBanner?: string,
): Promise<void> {
  await submit(page, cmd)
  if (requiredBanner) {
    await expect
      .poll(async () => outputAfterCommand(await screen(page), cmd), {
        timeout: OUTPUT_POLL_TIMEOUT_MS,
      })
      .toContain(requiredBanner)
  }
  await expect
    .poll(async () => outputAfterCommand(await screen(page), cmd), {
      timeout: OUTPUT_POLL_TIMEOUT_MS,
    })
    .toMatch(WEBGPU_UNAVAILABLE_DIAGNOSTIC)
  await expect.poll(() => screen(page), { timeout: OUTPUT_POLL_TIMEOUT_MS }).toMatch(PROMPT_PATTERN)
  await expect(page.locator('.wayland-window')).toHaveCount(0)
}

async function verifyNonWebGpuShmFlow(
  page: Page,
  weston: string | undefined,
  replayRequests: readonly string[],
): Promise<void> {
  const shmCommand = weston ? Client.WestonShm : Client.BuiltInShm
  const shmTitle = weston ? WindowTitle.WestonShm : WindowTitle.BuiltInShm
  await submit(page, shmCommand)
  await expect(waylandWindow(page, shmTitle)).toBeVisible()
  const shmCanvas = await canvasSelectorOf(page, shmTitle)
  if (weston) {
    await expectAnimatedAdvance(page, shmCanvas)
  } else {
    await expect.poll(() => sampleCanvasPixel(page, shmCanvas, 32, 32)).toEqual([...SHM_RED])
  }
  await closeWaylandByTitle(page, shmTitle)
  await expect.poll(() => screen(page), { timeout: OUTPUT_POLL_TIMEOUT_MS }).toMatch(PROMPT_PATTERN)
  expect(replayRequests).toEqual([])
}

async function verifyUnavailableOpenGlClients(
  page: Page,
  hasWebGpu: boolean,
  binaries: GraphicsBinaries,
): Promise<void> {
  if (hasWebGpu) return
  if (binaries.gears) {
    await expectWebGpuUnavailableExit(page, Client.WinkGears, 'GEARS_FAIL')
  }
  if (binaries.studio) {
    await expectWebGpuUnavailableExit(page, Client.Sdl3Studio, 'SDL_CreateWindow')
  }
  if (binaries.scene) {
    await expectWebGpuUnavailableExit(page, Client.WinkScene, 'SCENE_FAIL')
  }
}

async function runNonWebGpuBrowserRegression(
  page: Page,
  binaries: GraphicsBinaries,
): Promise<void> {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))

  const replayRequests = trackRequests(page, isGpuReplayUrl)
  await openDesktop(page)
  await installOpenGlClients(page, binaries)
  await installShmClient(page, binaries.weston)
  const hasWebGpu = await hasWorkerWebGpuAdapter(page)

  await verifyNonWebGpuShmFlow(page, binaries.weston, replayRequests)
  await verifyUnavailableOpenGlClients(page, hasWebGpu, binaries)

  const desktop = await loadDesktopModule(page)
  await expectNoWaylandLeaks(page, desktop)
  await command(page, 'echo STILL_USABLE', 'STILL_USABLE')
  expect(pageErrors).toEqual([])
}

test.describe('Non-WebGPU browser regression gate', () => {
  test.skip(
    ({ browserName }) => browserName === 'chromium',
    'Non-WebGPU browser regression runs on Firefox and WebKit',
  )

  test('keeps Ghostty and SHM green and fails OpenGL clients cleanly without hanging', async ({
    page,
  }) => {
    test.setTimeout(240_000)
    const weston = optionalBinaryPath(ENV_WESTON_SHM)
    const gears = optionalBinaryPath(ENV_WINK_GEARS)
    const studio = optionalBinaryPath(ENV_SDL3_STUDIO)
    const scene = optionalBinaryPath(ENV_WINK_GL33_SCENE)
    await runNonWebGpuBrowserRegression(page, { weston, gears, studio, scene })
  })
})
