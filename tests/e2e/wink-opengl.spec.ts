import { expect, type BrowserContext, type Page } from '@playwright/test'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import getPort from 'get-port'
import { stagePreview } from '../../scripts/stage-preview.ts'
import { LayoutMode, type LayoutModeValue } from '../../src/wm'
import { command, installBinary, sampleCanvasPixel, screen, submit } from './console'
import {
  canvasDigest,
  clickUncovered,
  expectNoWaylandLeaks,
  focusWindow,
  hasWorkerWebGpuAdapter,
  isGpuReplayUrl,
  loadDesktopModule,
  openTerminalWindow,
  type CanvasDigest,
} from './desktop'
import { SOFTWARE_WEBGPU_ARGS } from './gpu-guest'
import { buildWaylandShmGuestWasm } from './wayland-client'
import { open, test } from './workspace'

const ENV_SDL3_STUDIO = 'SDL3_GL_STUDIO_WASM'
const ENV_WINK_GEARS = 'WINK_GEARS_WASM'
const ENV_WINK_GL33_SCENE = 'WINK_GL33_SCENE_WASM'
const ENV_WESTON_SHM = 'WESTON_SIMPLE_SHM_WASM'

const PRIMARY_TERMINAL = 'terminal-1'
const PROMPT_PATTERN = /~ \$$/
const SHM_RED = [0xff, 0x20, 0x10, 0xff] as const
const MIN_NON_BLACK_PIXELS = 100
const DEMO_REQUEST_PATTERN = /\/demos\//
const WEBGPU_UNAVAILABLE_DIAGNOSTIC =
  /(?:wink:\s*adapter request failed:\s*(?:No adapter available|GPU connection (?:unavailable|closed))|wink_init failed:\s*no WebGPU adapter or device|(?:missing|no)\s+waffle_webgpu_manager_v1\s+global|waffle_webgpu_manager_v1\s+(?:global\s+)?(?:missing|unavailable|not advertised))/i

const DemoCommand = {
  Sdl3Studio: 'sdl3-gl-studio',
  WinkGears: 'wink-gears',
  WinkScene: 'wink-gl33-scene',
  WestonShm: 'weston-simple-shm',
  StagedShm: 'staged-shm-demo',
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
const SERVER_START_TIMEOUT_MS = 15_000
const FRAME_POLL_TIMEOUT_MS = 60_000
const OUTPUT_POLL_TIMEOUT_MS = 60_000

type Desktop = Awaited<ReturnType<typeof loadDesktopModule>>

interface StagedServer {
  readonly url: string
  close(): Promise<void>
}

interface StagedDemoSpec {
  readonly name: string
  readonly sourcePath?: string
  readonly bytes?: Uint8Array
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

async function isHttpReady(url: string): Promise<boolean> {
  try {
    return (await fetch(url)).ok
  } catch {
    return false
  }
}

async function waitForHttpReady(url: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + SERVER_START_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Staged preview server exited early with code ${child.exitCode}`)
    }
    if (await isHttpReady(url)) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out waiting for staged preview server at ${url}`)
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return
  child.kill('SIGTERM')
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolve()
    }, 3_000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

async function writeStagedDemoInputs(
  demosDir: string,
  demos: readonly StagedDemoSpec[],
): Promise<void> {
  await mkdir(demosDir, { recursive: true })
  for (const demo of demos) {
    const dest = join(demosDir, `${demo.name}.wasm`)
    if (demo.sourcePath) {
      await copyFile(demo.sourcePath, dest)
      continue
    }
    if (demo.bytes) await writeFile(dest, demo.bytes)
  }
}

async function startStagedPreview(demos: readonly StagedDemoSpec[]): Promise<StagedServer> {
  const root = await mkdtemp(join(tmpdir(), 'waffle-w4b-preview-'))
  const demosDir = join(root, 'demos-in')
  const stageDir = join(root, 'staged')
  let child: ChildProcess | undefined
  try {
    await writeStagedDemoInputs(demosDir, demos)
    await stagePreview({ target: stageDir, demosDir })
    const port = await getPort({ host: '127.0.0.1' })
    const url = `http://127.0.0.1:${port}`
    child = spawn('bun', [join(stageDir, 'server.ts')], {
      env: { ...process.env, HOST: '127.0.0.1', PORT: String(port) },
      stdio: 'ignore',
    })
    await waitForHttpReady(url, child)
    const liveChild = child
    return {
      url,
      async close() {
        await stopChild(liveChild)
        await rm(root, { recursive: true, force: true })
      },
    }
  } catch (error) {
    if (child) await stopChild(child)
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

async function collectStagedDemos(paths: {
  readonly studio?: string
  readonly gears?: string
  readonly scene?: string
  readonly weston?: string
}): Promise<StagedDemoSpec[]> {
  const demos: StagedDemoSpec[] = []
  if (paths.studio) demos.push({ name: DemoCommand.Sdl3Studio, sourcePath: paths.studio })
  if (paths.gears) demos.push({ name: DemoCommand.WinkGears, sourcePath: paths.gears })
  if (paths.scene) demos.push({ name: DemoCommand.WinkScene, sourcePath: paths.scene })
  if (paths.weston) demos.push({ name: DemoCommand.WestonShm, sourcePath: paths.weston })
  else demos.push({ name: DemoCommand.StagedShm, bytes: await buildWaylandShmGuestWasm() })
  return demos
}

async function launchStudioWindows(page: Page): Promise<void> {
  await submit(page, DemoCommand.Sdl3Studio)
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

test('idle boot, system commands, and SHM fetch zero GPU replay, and staged demos load lazily on demand', async ({
  page,
}) => {
  test.setTimeout(180_000)
  const shmBytes = await buildWaylandShmGuestWasm()
  const staged = await startStagedPreview([{ name: DemoCommand.StagedShm, bytes: shmBytes }])
  try {
    const replayRequests = trackRequests(page, isGpuReplayUrl)
    const demoRequests = trackRequests(page, (url) => DEMO_REQUEST_PATTERN.test(url))

    await open(page, staged.url)
    await expect.poll(() => screen(page)).toContain('Waffle OS (wasm32-wasi)')
    await expect.poll(() => screen(page)).toMatch(PROMPT_PATTERN)
    expect(replayRequests).toEqual([])
    expect(demoRequests).toEqual([])

    await command(page, 'echo W4B_IDLE_OK', 'W4B_IDLE_OK')
    await command(page, 'pwd', '/home/user')
    expect(replayRequests).toEqual([])
    expect(demoRequests).toEqual([])

    // Explicit path-qualified SHM guest never fetches GPU replay or /demos/manifest.json.
    await installBinary(page, '/home/user/shm', shmBytes)
    await submit(page, './shm')
    await expect(waylandWindow(page, WindowTitle.BuiltInShm)).toBeVisible()
    const directCanvas = await canvasSelectorOf(page, WindowTitle.BuiltInShm)
    await expect.poll(() => sampleCanvasPixel(page, directCanvas, 32, 32)).toEqual([...SHM_RED])
    await closeWaylandByTitle(page, WindowTitle.BuiltInShm)
    await expect.poll(() => screen(page)).toMatch(PROMPT_PATTERN)
    expect(replayRequests).toEqual([])
    expect(demoRequests).toEqual([])

    // Bare staged demo command fetches manifest + verified binary lazily on demand.
    await submit(page, DemoCommand.StagedShm)
    await expect(waylandWindow(page, WindowTitle.BuiltInShm)).toBeVisible()
    const stagedCanvas = await canvasSelectorOf(page, WindowTitle.BuiltInShm)
    await expect.poll(() => sampleCanvasPixel(page, stagedCanvas, 32, 32)).toEqual([...SHM_RED])
    expect(replayRequests).toEqual([])
    expect(demoRequests.some((url) => url.endsWith('/demos/manifest.json'))).toBe(true)
    expect(demoRequests.some((url) => url.endsWith(`/demos/${DemoCommand.StagedShm}.wasm`))).toBe(
      true,
    )
    const fetchCountAfterFirstLaunch = demoRequests.length

    await closeWaylandByTitle(page, WindowTitle.BuiltInShm)
    await expect.poll(() => screen(page)).toMatch(PROMPT_PATTERN)

    // Second launch reuses cached manifest + verified /var/cache/waffle-demos binary without re-fetching.
    await submit(page, DemoCommand.StagedShm)
    await expect(waylandWindow(page, WindowTitle.BuiltInShm)).toBeVisible()
    const reopenCanvas = await canvasSelectorOf(page, WindowTitle.BuiltInShm)
    await expect.poll(() => sampleCanvasPixel(page, reopenCanvas, 32, 32)).toEqual([...SHM_RED])
    expect(demoRequests).toHaveLength(fetchCountAfterFirstLaunch)
    expect(replayRequests).toEqual([])

    await closeWaylandByTitle(page, WindowTitle.BuiltInShm)
    const desktop = await loadDesktopModule(page)
    await expectNoWaylandLeaks(page, desktop)
  } finally {
    await staged.close()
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
  await focusWindow(page, desktop, win1Id)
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

  const shmCommand = binaries.weston ? DemoCommand.WestonShm : DemoCommand.StagedShm
  const shmTitle = binaries.weston ? WindowTitle.WestonShm : WindowTitle.BuiltInShm
  const shmAnimated = Boolean(binaries.weston)
  const replayRequests = trackRequests(page, isGpuReplayUrl)

  await expect.poll(() => screen(page)).toContain('Waffle OS (wasm32-wasi)')
  await expect.poll(() => screen(page)).toMatch(PROMPT_PATTERN)
  await command(page, 'echo W4B_BOOT_OK', 'W4B_BOOT_OK')
  expect(replayRequests).toEqual([])
  expect(await hasWorkerWebGpuAdapter(page)).toBe(true)

  const desktop = await loadDesktopModule(page)

  // Launch SDL3 multi-window GL studio (2 shared-context GL windows).
  await launchStudioWindows(page)
  await waitTerminalContains(page, desktop, PRIMARY_TERMINAL, 'SDL3_READY')
  expect(replayRequests.length).toBeGreaterThan(0)

  // Launch wink-gears concurrently in terminal 2.
  const gearsTerm = await openTerminalWindow(page, desktop)
  await submit(page, DemoCommand.WinkGears)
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

  // Verify independent non-blank pixels (and stable-dimension animation on continuous GL demos).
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
  await waitTerminalContains(page, desktop, PRIMARY_TERMINAL, 'SDL3_RESIZE window=1')
  await waitTerminalContains(page, desktop, gearsTerm, 'GEARS_FRAME 4')

  await exerciseStudioInput(page, desktop, win1Canvas)

  // Close Studio Window 1 while Studio Window 2, wink-gears, and SHM stay live & animating.
  await closeWaylandByTitle(page, WindowTitle.StudioViewport, desktop)
  await waitTerminalContains(page, desktop, PRIMARY_TERMINAL, 'SDL3_WINDOW_CLOSED window=1')
  await expectAnimatedAdvance(page, win2Canvas)
  await waitNonBlankHash(page, gearsCanvas)

  // Close Studio Window 2 -> clean exit with zero WebGPU errors.
  await closeWaylandByTitle(page, WindowTitle.StudioMonitor, desktop)
  await waitTerminalContains(
    page,
    desktop,
    PRIMARY_TERMINAL,
    'SDL3_STUDIO_OK webgpu_errors=0 device_lost=0',
  )
  await waitTerminalPrompt(page, desktop, PRIMARY_TERMINAL)

  // Close wink-gears and SHM cleanly.
  await closeWaylandByTitle(page, WindowTitle.WinkGears, desktop)
  await waitTerminalContains(page, desktop, gearsTerm, 'GEARS_OK')
  await waitTerminalContains(page, desktop, gearsTerm, 'webgpu_errors=0 device_lost=0')
  await waitTerminalPrompt(page, desktop, gearsTerm)

  await closeWaylandByTitle(page, shmTitle, desktop)
  await waitTerminalPrompt(page, desktop, shmTerm)
  await expectNoWaylandLeaks(page, desktop)

  // Reopen lifecycle: launch sdl3-gl-studio a second time and close cleanly.
  await focusWindow(page, desktop, PRIMARY_TERMINAL)
  await launchStudioWindows(page)
  await expectAnimatedAdvance(page, await canvasSelectorOf(page, WindowTitle.StudioViewport))
  await expectAnimatedAdvance(page, await canvasSelectorOf(page, WindowTitle.StudioMonitor))
  await closeWaylandByTitle(page, WindowTitle.StudioViewport, desktop)
  await closeWaylandByTitle(page, WindowTitle.StudioMonitor, desktop)
  await waitTerminalPrompt(page, desktop, PRIMARY_TERMINAL)
  await expectNoWaylandLeaks(page, desktop)

  // Optional wink-gl33-scene OpenGL 3.2 Core FBO + GL_R32UI picking verification.
  if (binaries.scene) {
    await focusWindow(page, desktop, PRIMARY_TERMINAL)
    await submit(page, DemoCommand.WinkScene)
    await expect(waylandWindow(page, WindowTitle.WinkScene)).toBeVisible({
      timeout: FRAME_POLL_TIMEOUT_MS,
    })
    await waitNonBlankHash(page, await canvasSelectorOf(page, WindowTitle.WinkScene))
    await waitTerminalContains(
      page,
      desktop,
      PRIMARY_TERMINAL,
      'SCENE_PICK_OK obj1=101 obj2=202 bg=0',
    )
    await closeWaylandByTitle(page, WindowTitle.WinkScene, desktop)
    await waitTerminalContains(
      page,
      desktop,
      PRIMARY_TERMINAL,
      'SCENE_OK webgpu_errors=0 device_lost=0',
    )
    await waitTerminalPrompt(page, desktop, PRIMARY_TERMINAL)
    await expectNoWaylandLeaks(page, desktop)
  }

  expect(pageErrors).toEqual([])
}

async function verifyRetinaStudio(page: Page, desktop: Desktop): Promise<void> {
  await focusWindow(page, desktop, PRIMARY_TERMINAL)
  await launchStudioWindows(page)
  await waitTerminalContains(page, desktop, PRIMARY_TERMINAL, 'SDL3_READY')
  await waitTerminalContains(page, desktop, PRIMARY_TERMINAL, 'scale=2.00')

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
    PRIMARY_TERMINAL,
    'SDL3_STUDIO_OK webgpu_errors=0 device_lost=0',
  )
  await waitTerminalPrompt(page, desktop, PRIMARY_TERMINAL)
  await expectNoWaylandLeaks(page, desktop)
}

async function verifyRetinaGears(page: Page, desktop: Desktop): Promise<void> {
  await focusWindow(page, desktop, PRIMARY_TERMINAL)
  await submit(page, DemoCommand.WinkGears)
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
  await focusByChord(page, desktop, PRIMARY_TERMINAL)
  await expect
    .poll(async () => outputAfterCommand(await screen(page), DemoCommand.WinkGears), {
      timeout: OUTPUT_POLL_TIMEOUT_MS,
    })
    .toContain('GEARS_OK')
  await expect
    .poll(async () => outputAfterCommand(await screen(page), DemoCommand.WinkGears), {
      timeout: OUTPUT_POLL_TIMEOUT_MS,
    })
    .toContain('webgpu_errors=0 device_lost=0')
  await waitTerminalPrompt(page, desktop, PRIMARY_TERMINAL)
  await expectNoWaylandLeaks(page, desktop)
}

async function verifyRetinaScene(page: Page, desktop: Desktop): Promise<void> {
  await focusWindow(page, desktop, PRIMARY_TERMINAL)
  await submit(page, DemoCommand.WinkScene)
  await expect(waylandWindow(page, WindowTitle.WinkScene)).toBeVisible({
    timeout: FRAME_POLL_TIMEOUT_MS,
  })
  const sceneCanvas = await canvasSelectorOf(page, WindowTitle.WinkScene)
  await waitNonBlankDigest(page, sceneCanvas)
  await waitTerminalContains(
    page,
    desktop,
    PRIMARY_TERMINAL,
    'SCENE_PICK_OK obj1=101 obj2=202 bg=0',
  )
  await markCanvasTokens(page, [sceneCanvas])
  for (const mode of [LayoutMode.Scrolling, LayoutMode.Tiling, LayoutMode.Floating]) {
    await switchDesktopLayout(page, desktop, mode)
    await waitNonBlankDigest(page, sceneCanvas)
  }
  expect(await readCanvasTokens(page, [sceneCanvas])).toEqual(['canvas-0'])

  await closeWaylandByTitle(page, WindowTitle.WinkScene, desktop)
  await focusByChord(page, desktop, PRIMARY_TERMINAL)
  await expect
    .poll(async () => outputAfterCommand(await screen(page), DemoCommand.WinkScene), {
      timeout: OUTPUT_POLL_TIMEOUT_MS,
    })
    .toContain('SCENE_OK webgpu_errors=0 device_lost=0')
  await waitTerminalPrompt(page, desktop, PRIMARY_TERMINAL)
  await expectNoWaylandLeaks(page, desktop)
}

async function runRetinaOpenGlGate(
  page: Page,
  binaries: { readonly scene?: string },
): Promise<void> {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))

  expect(await page.evaluate(() => window.devicePixelRatio)).toBe(RETINA_SCALE_FACTOR)
  await expect.poll(() => screen(page)).toContain('Waffle OS (wasm32-wasi)')
  await expect.poll(() => screen(page)).toMatch(PROMPT_PATTERN)
  expect(await hasWorkerWebGpuAdapter(page)).toBe(true)

  const desktop = await loadDesktopModule(page)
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
    const demos = await collectStagedDemos({ studio: studio!, gears: gears!, scene, weston })
    const staged = await startStagedPreview(demos)
    let context: BrowserContext | undefined
    try {
      context = await playwright.chromium.launchPersistentContext('', {
        baseURL: staged.url,
        viewport: STUDIO_VIEWPORT,
        args: SOFTWARE_WEBGPU_ARGS,
      })
      const page = await context.newPage()
      await open(page, staged.url)
      await runRealOpenGlMultiWindowGate(page, {
        studio: studio!,
        gears: gears!,
        scene,
        weston,
      })
    } finally {
      await context?.close()
      await staged.close()
    }
  })

  test('runs sdl3-gl-studio, wink-gears, and wink-gl33-scene cleanly at Retina deviceScaleFactor=2', async ({
    playwright,
  }) => {
    const studio = optionalBinaryPath(ENV_SDL3_STUDIO)
    const gears = optionalBinaryPath(ENV_WINK_GEARS)
    test.skip(
      !studio || !gears,
      `Set ${ENV_SDL3_STUDIO} and ${ENV_WINK_GEARS} to run the real OpenGL/SDL3 browser gate`,
    )
    const scene = optionalBinaryPath(ENV_WINK_GL33_SCENE)

    test.setTimeout(360_000)
    const demos = await collectStagedDemos({ studio: studio!, gears: gears!, scene })
    const staged = await startStagedPreview(demos)
    let context: BrowserContext | undefined
    try {
      context = await playwright.chromium.launchPersistentContext('', {
        baseURL: staged.url,
        viewport: RETINA_VIEWPORT,
        deviceScaleFactor: RETINA_SCALE_FACTOR,
        args: SOFTWARE_WEBGPU_ARGS,
      })
      const page = await context.newPage()
      await open(page, staged.url)
      await runRetinaOpenGlGate(page, { scene })
    } finally {
      await context?.close()
      await staged.close()
    }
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
  const shmCommand = weston ? DemoCommand.WestonShm : DemoCommand.StagedShm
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

async function verifyUnavailableOpenGlDemos(
  page: Page,
  hasWebGpu: boolean,
  binaries: {
    readonly gears?: string
    readonly studio?: string
    readonly scene?: string
  },
): Promise<void> {
  if (hasWebGpu) return
  if (binaries.gears) {
    await expectWebGpuUnavailableExit(page, DemoCommand.WinkGears, 'GEARS_FAIL')
  }
  if (binaries.studio) {
    await expectWebGpuUnavailableExit(page, DemoCommand.Sdl3Studio, 'SDL_CreateWindow')
  }
  if (binaries.scene) {
    await expectWebGpuUnavailableExit(page, DemoCommand.WinkScene, 'SCENE_FAIL')
  }
}

async function runNonWebGpuBrowserRegression(
  page: Page,
  url: string,
  binaries: {
    readonly weston?: string
    readonly gears?: string
    readonly studio?: string
    readonly scene?: string
  },
): Promise<void> {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))

  const replayRequests = trackRequests(page, isGpuReplayUrl)
  await open(page, url)
  await expect.poll(() => screen(page)).toContain('Waffle OS (wasm32-wasi)')
  await expect.poll(() => screen(page)).toMatch(PROMPT_PATTERN)
  const hasWebGpu = await hasWorkerWebGpuAdapter(page)

  await verifyNonWebGpuShmFlow(page, binaries.weston, replayRequests)
  await verifyUnavailableOpenGlDemos(page, hasWebGpu, binaries)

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

  test('keeps Ghostty and SHM green and fails OpenGL demos cleanly without hanging', async ({
    page,
  }) => {
    test.setTimeout(240_000)
    const weston = optionalBinaryPath(ENV_WESTON_SHM)
    const gears = optionalBinaryPath(ENV_WINK_GEARS)
    const studio = optionalBinaryPath(ENV_SDL3_STUDIO)
    const scene = optionalBinaryPath(ENV_WINK_GL33_SCENE)
    const demos = await collectStagedDemos({ studio, gears, scene, weston })
    const staged = await startStagedPreview(demos)
    try {
      await runNonWebGpuBrowserRegression(page, staged.url, { weston, gears, studio, scene })
    } finally {
      await staged.close()
    }
  })
})
