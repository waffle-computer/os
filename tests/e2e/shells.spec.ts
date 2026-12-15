import { expect, type BrowserContext, type Page } from '@playwright/test'
import { existsSync, readFileSync } from 'node:fs'
import { command, installBinary, sampleCanvasPixel, screen, start, submit } from './console'
import { canvasDigest, focusWindow, loadDesktopModule } from './desktop'
import { gpuGuest, SOFTWARE_WEBGPU_ARGS } from './gpu-guest'
import { buildWaylandShmGuestWasm } from './wayland-client'
import { current, open, ready, reset, test } from './workspace'

const TOTAL_PROGRAMS = 44
const MISSING_ONE = TOTAL_PROGRAMS - 1
const PRIMARY_TERMINAL = 'terminal-1'
const WESTON_ENV = 'WESTON_SIMPLE_SHM_WASM'
const TRIANGLE_ENV = 'WAFFLE_WGPU_TRIANGLE_WASM'
const SHM_GUEST_PATH = '/home/user/shell-shm'
const GPU_GUEST_PATH = '/home/user/shell-gpu'
const GPU_REPLAY_PATTERN = /\/assets\/service-(?!worker-|pipes-)[^/]+\.js$|\/gpu\/replay/
const BRACKETED_PASTE_ON = '\x1b[?2004h'
const BRACKETED_PASTE_OFF = '\x1b[?2004l'
const BG_SCRIPT_PATH = '/home/user/bg-orphan.py'
const BG_SCRIPT_BODY = [
  'import signal, sys, time',
  'signal.signal(signal.SIGHUP, signal.SIG_IGN)',
  'open(sys.argv[1], "w").write("alive")',
  'while True:',
  '  time.sleep(60)',
].join('\n')

const Shell = {
  Dash: 'dash',
  BinDash: '/bin/dash',
  BinSh: '/bin/sh',
  Bash: 'bash',
  BinBash: '/bin/bash',
} as const

const Prompt = {
  Launcher: /~ \$$/,
  Dash: /(?:^|\n)\$$/,
  Bash: /bash-[\d.]+\$$/,
} as const

const Color = {
  ShmRed: [0xff, 0x20, 0x10, 0xff] as const,
  GpuGreen: [0, 255, 0, 255] as const,
  TriangleFill: [38, 217, 166, 255] as const,
} as const

const MobileViewport = { width: 390, height: 844 } as const
const ResizedViewport = { width: 920, height: 520 } as const
const DesktopViewport = { width: 1280, height: 720 } as const
const HTTP_UNAVAILABLE = 503
const PIXEL_TOLERANCE = 2
const NON_BLACK_MIN = 100
const LONG_TIMEOUT_MS = 180_000
const POLL_TIMEOUT_MS = 120_000

async function holdAsset(page: Page, glob: string) {
  const gate = Promise.withResolvers<void>()
  let count = 0
  await page.route(glob, async (route) => {
    count++
    await gate.promise
    await route.continue()
  })
  return { count: () => count, release: gate.resolve }
}

function recordReplayRequests(page: Page) {
  const hits: string[] = []
  page.on('request', (request) => {
    if (GPU_REPLAY_PATTERN.test(request.url())) hits.push(request.url())
  })
  return hits
}

function optionalCompiledBinary(envKey: string): Uint8Array | undefined {
  const location = process.env[envKey]
  if (!location) return undefined
  if (!existsSync(location)) throw new Error(`${envKey} points to missing binary: ${location}`)
  return new Uint8Array(readFileSync(location))
}

function pixelClose(actual: readonly number[], expected: readonly number[]) {
  return actual.every((channel, index) => Math.abs(channel - expected[index]!) <= PIXEL_TOLERANCE)
}

async function waitForOutput(page: Page, text: string) {
  await expect.poll(() => screen(page), { timeout: POLL_TIMEOUT_MS }).toContain(text)
}

async function waitForPrompt(page: Page, pattern: RegExp) {
  await expect.poll(() => screen(page), { timeout: POLL_TIMEOUT_MS }).toMatch(pattern)
}

function extractShellOutput(
  before: string,
  after: string,
  line: string,
  prompt: RegExp,
): string | undefined {
  const delta = after.startsWith(before) ? after.slice(before.length) : after
  const echoIndex = delta.lastIndexOf(line)
  if (echoIndex < 0) return undefined
  const afterEcho = delta.slice(echoIndex + line.length)
  if (!afterEcho.startsWith('\n')) return undefined
  const body = afterEcho.slice(1)
  const match = prompt.exec(body)
  if (!match) return undefined
  return body.slice(0, match.index)
}

async function runInShell(page: Page, line: string, expected: string, prompt: RegExp) {
  const before = await screen(page)
  await submit(page, line)
  await expect
    .poll(async () => extractShellOutput(before, await screen(page), line, prompt), {
      timeout: POLL_TIMEOUT_MS,
    })
    .toContain(expected)
}

async function startCapturedShells(owner: Awaited<ReturnType<typeof current>>) {
  return owner.evaluateHandle(
    (s, cmds) => {
      let settledCount = 0
      const markSettled = () => {
        settledCount++
      }
      const dashRun = s.runCaptured(cmds.dash, ['-c', 'echo hello | grep hello'])
      const shRun = s.runCaptured(cmds.sh, ['-c', 'echo ok | grep ok'])
      void dashRun.finally(markSettled)
      void shRun.finally(markSettled)
      return { dashRun, shRun, settled: () => settledCount > 0 }
    },
    { dash: Shell.Dash, sh: Shell.BinSh },
  )
}

async function screenDelta(page: Page, before: string): Promise<string> {
  const after = await screen(page)
  return after.startsWith(before) ? after.slice(before.length) : after
}

async function startLiveCat(page: Page, tag: string) {
  const before = await screen(page)
  await submit(page, `echo ${tag}_GO; cat`)
  const goLine = new RegExp(`\\n${tag}_GO(?:\\n|$)`)
  await expect.poll(() => screenDelta(page, before), { timeout: POLL_TIMEOUT_MS }).toMatch(goLine)
  await submit(page, `${tag}_LIVE`)
  await waitForOutput(page, `\n${tag}_LIVE\n${tag}_LIVE`)
}

async function primaryGeometry(owner: Awaited<ReturnType<typeof current>>) {
  return owner.evaluate((s) => {
    const channel = Reflect.get(s, 'primaryChannel') as {
      geometry: { cols: number; rows: number }
    }
    return channel.geometry
  })
}

async function verifyDesktopIdle(
  page: Page,
  desktop: Awaited<ReturnType<typeof loadDesktopModule>>,
) {
  await expect
    .poll(() => desktop.evaluate((d) => d.desktopSnapshot()))
    .toMatchObject({ waylandSurfaces: 0, gpuBindings: 0, popupCount: 0 })
  await command(page, 'pwd', '/home/user')
}

async function verifyWaylandWindowFromShell(
  page: Page,
  shellCmd: string,
  expectedMark: readonly number[] | undefined,
  markAtCenter: boolean,
) {
  await submit(page, shellCmd)
  const win = page.locator('.wayland-window').first()
  await expect(win).toBeVisible({ timeout: POLL_TIMEOUT_MS })
  const canvas = '.wayland-window .wayland-canvas'
  await expect
    .poll(async () => (await canvasDigest(page, canvas)).nonBlack, { timeout: POLL_TIMEOUT_MS })
    .toBeGreaterThan(NON_BLACK_MIN)
  if (expectedMark) {
    await expect
      .poll(
        async () => {
          const { width, height } = await canvasDigest(page, canvas)
          const px = markAtCenter ? Math.floor(width / 2) : 32
          const py = markAtCenter ? Math.floor(height / 2) : 32
          const actual = await sampleCanvasPixel(page, canvas, px, py)
          return pixelClose(actual, expectedMark)
        },
        { timeout: POLL_TIMEOUT_MS },
      )
      .toBe(true)
  }
  await page.locator('.wayland-window .wayland-close').first().click()
  await expect(page.locator('.wayland-window')).toHaveCount(0)
  await waitForPrompt(page, Prompt.Launcher)
}

test('readiness join: dash, /bin/sh, and bash wait for held grep and python-stdlib and honour Ctrl-C', async ({
  page,
}) => {
  test.setTimeout(LONG_TIMEOUT_MS)
  const grepHold = await holdAsset(page, '**/grep.wasm')
  const stdlibHold = await holdAsset(page, '**/python-stdlib.tgz')
  try {
    await open(page, '/')
    const owner = await current(page)
    await expect.poll(() => grepHold.count()).toBe(1)
    await expect.poll(() => stdlibHold.count()).toBe(1)
    await expect
      .poll(() =>
        owner.evaluate((s) =>
          s
            .listPrograms()
            .filter((unit) => unit.name === 'dash' || unit.name === 'bash')
            .every((unit) => unit.state.kind === 'installed'),
        ),
      )
      .toBe(true)

    await submit(page, `${Shell.Dash} -c 'echo hello | grep hello'`)
    await waitForOutput(page, `~ $ ${Shell.Dash} -c 'echo hello | grep hello'`)
    expect(await owner.evaluate((s) => s.attached)).toBe(false)
    await page.keyboard.press('Control+c')
    await waitForOutput(page, `${Shell.Dash} cancelled\n~ $`)
    await command(page, 'pwd', '/home/user')

    const captured = await startCapturedShells(owner)

    await submit(page, `${Shell.Bash} -c 'echo hi | grep hi'`)
    await waitForOutput(page, `~ $ ${Shell.Bash} -c 'echo hi | grep hi'`)
    expect(await owner.evaluate((s) => s.attached)).toBe(false)

    grepHold.release()
    await expect
      .poll(() => owner.evaluate((s) => s.status()), { timeout: POLL_TIMEOUT_MS })
      .toMatchObject({ installed: MISSING_ONE, total: TOTAL_PROGRAMS, pending: 1, failed: 0 })
    expect(await owner.evaluate((s) => s.attached)).toBe(false)
    expect(await captured.evaluate((h) => h.settled())).toBe(false)

    stdlibHold.release()
    await waitForOutput(page, 'hi\n~ $')
    const results = await captured.evaluate(async (h) => {
      const [dashRes, shRes] = await Promise.all([h.dashRun, h.shRun])
      const dec = new TextDecoder()
      return {
        dashCode: dashRes.exit?.kind === 'exited' ? dashRes.exit.code : -1,
        dashOut: dec.decode(dashRes.stdout.bytes),
        shCode: shRes.exit?.kind === 'exited' ? shRes.exit.code : -1,
        shOut: dec.decode(shRes.stdout.bytes),
      }
    })
    expect(results).toEqual({ dashCode: 0, dashOut: 'hello\n', shCode: 0, shOut: 'ok\n' })
    expect(await owner.evaluate((s) => s.status())).toMatchObject({
      installed: TOTAL_PROGRAMS,
      total: TOTAL_PROGRAMS,
      pending: 0,
      failed: 0,
    })
  } finally {
    grepHold.release()
    stdlibHold.release()
  }
})

test('recovery: failed download surfaces to shell launch and pkg install recovers cleanly', async ({
  page,
}) => {
  test.setTimeout(LONG_TIMEOUT_MS)
  let failGrep = true
  await page.route('**/grep.wasm', async (route) => {
    if (failGrep) {
      await route.fulfill({ status: HTTP_UNAVAILABLE })
      return
    }
    await route.continue()
  })
  await open(page, '/')
  const owner = await current(page)
  await expect
    .poll(() => owner.evaluate((s) => s.status()), { timeout: POLL_TIMEOUT_MS })
    .toMatchObject({ installed: MISSING_ONE, total: TOTAL_PROGRAMS, pending: 0, failed: 1 })

  await submit(page, `${Shell.Dash} -c 'echo hello | grep hello'`)
  await waitForOutput(page, `Download failed (${HTTP_UNAVAILABLE})`)
  await waitForPrompt(page, Prompt.Launcher)

  failGrep = false
  await command(page, 'pkg install grep', 'grep ready')
  await command(page, `${Shell.Dash} -c 'echo hello | grep hello'`, 'hello')
  await command(page, `${Shell.BinSh} -c 'echo ok | grep ok'`, 'ok')
  await command(page, `${Shell.Bash} -c 'echo hi | grep hi'`, 'hi')
})

test('partial reset resumes missing downloads cleanly before shell exec', async ({ page }) => {
  test.setTimeout(LONG_TIMEOUT_MS)
  const stdlibHold = await holdAsset(page, '**/python-stdlib.tgz')
  try {
    await open(page, '/')
    const owner = await current(page)
    await expect
      .poll(() => owner.evaluate((s) => s.status()), { timeout: POLL_TIMEOUT_MS })
      .toMatchObject({ installed: MISSING_ONE, total: TOTAL_PROGRAMS, pending: 1, failed: 0 })

    await reset(page)
    await expect(page.getByRole('status')).toContainText('Home reset.')
    await ready(page)
    expect(stdlibHold.count()).toBe(1)
    expect(await owner.evaluate((s) => s.status())).toMatchObject({
      installed: MISSING_ONE,
      pending: 1,
      failed: 0,
    })

    await submit(page, `${Shell.Bash} -c 'python3 -c "print(6 * 7)" | grep 42'`)
    await expect.poll(() => stdlibHold.count()).toBe(2)
    expect(await owner.evaluate((s) => s.attached)).toBe(false)

    stdlibHold.release()
    await waitForOutput(page, '42\n~ $')
    expect(await owner.evaluate((s) => s.status())).toMatchObject({
      installed: TOTAL_PROGRAMS,
      total: TOTAL_PROGRAMS,
      pending: 0,
      failed: 0,
    })
  } finally {
    stdlibHold.release()
  }
})

test('orphan background teardown stops SIGHUP-ignoring children on dash/bash exit without harming sibling terminals', async ({
  page,
}) => {
  test.setTimeout(LONG_TIMEOUT_MS)
  await start(page)
  const owner = await current(page)
  const desktop = await loadDesktopModule(page)
  const siblingId = await desktop.evaluate((d) => d.openNewTerminal())
  expect(siblingId).not.toBeNull()
  await waitForOutput(page, 'Welcome to Waffle OS (wasm32-wasi)\n~ $')
  await command(page, 'echo sibling-ready', 'sibling-ready')

  await focusWindow(page, desktop, PRIMARY_TERMINAL)
  await owner.evaluate((s, args) => s.runtime.filesystem.writeFile(args.path, args.body), {
    path: BG_SCRIPT_PATH,
    body: BG_SCRIPT_BODY,
  })

  const cases = [
    {
      cmd: Shell.Dash,
      prompt: Prompt.Dash,
      sentinel: '/home/user/bg-dash',
      exitOutput: 'exit-drain-dash\n',
    },
    {
      cmd: Shell.Bash,
      prompt: Prompt.Bash,
      sentinel: '/home/user/bg-bash',
      exitOutput: 'exit-drain-bash\nexit\n',
    },
  ] as const

  for (const entry of cases) {
    await submit(page, `${entry.cmd} -i`)
    await waitForPrompt(page, entry.prompt)
    await submit(page, `(trap '' HUP; python3 ${BG_SCRIPT_PATH} ${entry.sentinel}) &`)
    await expect
      .poll(
        () =>
          owner.evaluate(
            async (s, path) => Boolean(await s.runtime.filesystem.lookup(path)),
            entry.sentinel,
          ),
        { timeout: POLL_TIMEOUT_MS },
      )
      .toBe(true)
    await runInShell(page, `echo drain-${entry.cmd}`, `drain-${entry.cmd}`, entry.prompt)
    const beforeExit = await screen(page)
    await submit(page, `echo exit-drain-${entry.cmd}; exit`)
    await expect
      .poll(
        async () =>
          extractShellOutput(
            beforeExit,
            await screen(page),
            `echo exit-drain-${entry.cmd}; exit`,
            Prompt.Launcher,
          ),
        { timeout: POLL_TIMEOUT_MS },
      )
      .toBe(entry.exitOutput)
    expect(await owner.evaluate((s) => s.attached)).toBe(false)
    await command(page, `echo after-${entry.cmd}`, `after-${entry.cmd}`)
  }

  await focusWindow(page, desktop, siblingId!)
  await command(page, 'echo sibling-alive', 'sibling-alive')
})

test('interactive dash -i runs pipelines, redirections, subshells, command substitution, Ctrl-C ($?=130), and Ctrl-D exit', async ({
  page,
}) => {
  test.setTimeout(LONG_TIMEOUT_MS)
  await start(page)
  await submit(page, `${Shell.Dash} -i`)
  await waitForPrompt(page, Prompt.Dash)

  await runInShell(page, 'echo hello world | grep world', 'hello world', Prompt.Dash)
  await runInShell(page, 'echo redirected > dash-out && cat dash-out', 'redirected', Prompt.Dash)
  await runInShell(page, '(cd / && pwd); pwd', '/\n/home/user', Prompt.Dash)
  await runInShell(page, 'echo "sub=$(echo ok)"', 'sub=ok', Prompt.Dash)

  await startLiveCat(page, 'DASH')
  await page.keyboard.press('Control+c')
  await waitForPrompt(page, Prompt.Dash)
  await runInShell(page, 'echo "DASH_RC=$?"', 'DASH_RC=130', Prompt.Dash)

  await page.keyboard.press('Control+d')
  await waitForPrompt(page, Prompt.Launcher)
  await command(page, 'echo dash-done', 'dash-done')
})

test('interactive bash -i supports env, TERMCAP bracketed paste toggles, resize, Readline, Bash features, job control, Ctrl-C, and nested bash-in-dash', async ({
  page,
}) => {
  test.setTimeout(LONG_TIMEOUT_MS)
  await start(page)
  const owner = await current(page)
  const rawTap = await owner.evaluateHandle((s) => {
    const channel = Reflect.get(s, 'primaryChannel') as {
      output?: (bytes: Uint8Array) => void | Promise<void>
    }
    const original = channel.output
    const decoder = new TextDecoder()
    let raw = ''
    channel.output = (bytes: Uint8Array) => {
      raw += decoder.decode(bytes, { stream: true })
      return original?.(bytes)
    }
    return {
      text: () => raw,
      restore: () => {
        channel.output = original
      },
    }
  })

  try {
    await submit(page, `${Shell.Bash} -i`)
    await waitForPrompt(page, Prompt.Bash)

    await runInShell(
      page,
      'printf "SH=%s TC=%s\\n" "$SHELL" "$TERMCAP"',
      'SH=/bin/dash TC=xterm-256color|xterm:',
      Prompt.Bash,
    )
    await runInShell(
      page,
      'bind -v | grep bracketed-paste',
      'set enable-bracketed-paste on',
      Prompt.Bash,
    )
    await expect
      .poll(() => rawTap.evaluate((t, seq) => t.text().includes(seq), BRACKETED_PASTE_ON))
      .toBe(true)
    await expect
      .poll(() => rawTap.evaluate((t, seq) => t.text().includes(seq), BRACKETED_PASTE_OFF))
      .toBe(true)

    const initialGrid = await primaryGeometry(owner)
    await runInShell(
      page,
      'shopt -s checkwinsize; echo "D1=${COLUMNS}x${LINES}"',
      'D1=',
      Prompt.Bash,
    )
    await page.setViewportSize(ResizedViewport)
    await expect.poll(() => primaryGeometry(owner)).not.toEqual(initialGrid)
    const resizedGrid = await primaryGeometry(owner)
    await runInShell(page, 'echo RESIZE_SYNC', 'RESIZE_SYNC', Prompt.Bash)
    await runInShell(
      page,
      'echo "D2=${COLUMNS}x${LINES}"',
      `D2=${resizedGrid.cols}x${resizedGrid.rows}`,
      Prompt.Bash,
    )
    await page.setViewportSize(DesktopViewport)

    await page.keyboard.type('discard line')
    await page.keyboard.press('Control+a')
    await page.keyboard.press('Control+k')
    await page.keyboard.type('echo rl-oXk')
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('Backspace')
    await page.keyboard.press('Enter')
    await waitForOutput(page, 'rl-ok')
    await waitForPrompt(page, Prompt.Bash)

    await runInShell(
      page,
      'arr=(alpha beta gamma); echo "ARR=${arr[1]}-${#arr[@]}"',
      'ARR=beta-3',
      Prompt.Bash,
    )
    await runInShell(
      page,
      '[[ waffle2026 =~ ^waffle([0-9]+)$ ]] && echo "RE=${BASH_REMATCH[1]}"',
      'RE=2026',
      Prompt.Bash,
    )
    await runInShell(page, '(set -o pipefail; false | true); echo "PF=$?"', 'PF=1', Prompt.Bash)
    await runInShell(page, 'cat <(echo PROCSUB_OK)', 'PROCSUB_OK', Prompt.Bash)

    await startLiveCat(page, 'JOB')
    await page.keyboard.press('Control+z')
    await waitForOutput(page, 'Stopped')
    await waitForPrompt(page, Prompt.Bash)
    await runInShell(page, 'jobs', 'Stopped', Prompt.Bash)
    await submit(page, 'fg')
    await waitForOutput(page, 'fg\ncat')
    await submit(page, 'FG_LIVE')
    await waitForOutput(page, 'FG_LIVE\nFG_LIVE')
    await page.keyboard.press('Control+d')
    await waitForPrompt(page, Prompt.Bash)
    await runInShell(page, 'echo AFTER_FG', 'AFTER_FG', Prompt.Bash)

    await startLiveCat(page, 'BASH')
    await page.keyboard.press('Control+c')
    await waitForPrompt(page, Prompt.Bash)
    await runInShell(page, 'echo "BASH_RC=$?"', 'BASH_RC=130', Prompt.Bash)

    await submit(page, 'exit')
    await waitForPrompt(page, Prompt.Launcher)

    await submit(page, `${Shell.Dash} -i`)
    await waitForPrompt(page, Prompt.Dash)
    await submit(page, `${Shell.Bash} -i`)
    await waitForPrompt(page, Prompt.Bash)
    await runInShell(page, 'echo NESTED_BASH_OK', 'NESTED_BASH_OK', Prompt.Bash)
    await submit(page, 'exit')
    await waitForPrompt(page, Prompt.Dash)
    await runInShell(page, 'echo BACK_IN_DASH', 'BACK_IN_DASH', Prompt.Dash)
    await submit(page, 'exit')
    await waitForPrompt(page, Prompt.Launcher)
    await command(page, 'echo bash-done', 'bash-done')
  } finally {
    await rawTap.evaluate((t) => t.restore()).catch(() => {})
    await page.setViewportSize(DesktopViewport).catch(() => {})
  }
})

test('Wayland SHM runs from /bin/dash -c and /bin/bash -c with zero early GPU replay fetch', async ({
  page,
}) => {
  test.setTimeout(LONG_TIMEOUT_MS)
  const replay = recordReplayRequests(page)
  await start(page)
  const desktop = await loadDesktopModule(page)

  await command(page, `${Shell.BinDash} -c 'echo dash-plain | grep dash-plain'`, 'dash-plain')
  await command(page, `${Shell.BinBash} -c 'echo bash-plain | grep bash-plain'`, 'bash-plain')
  expect(replay).toEqual([])

  const compiled = optionalCompiledBinary(WESTON_ENV)
  const bytes = compiled ?? (await buildWaylandShmGuestWasm())
  await installBinary(page, SHM_GUEST_PATH, bytes)
  const mark = compiled ? undefined : Color.ShmRed

  await verifyWaylandWindowFromShell(page, `${Shell.BinDash} -c '${SHM_GUEST_PATH}'`, mark, false)
  await verifyWaylandWindowFromShell(page, `${Shell.BinBash} -c '${SHM_GUEST_PATH}'`, mark, false)

  expect(replay).toEqual([])
  await verifyDesktopIdle(page, desktop)
})

test.describe('Chromium software WebGPU from shells', () => {
  test.skip(({ browserName }) => browserName !== 'chromium')

  test('WebGPU client runs from /bin/dash -c and /bin/bash -c with zero early replay fetch', async ({
    playwright,
    baseURL,
  }) => {
    test.setTimeout(LONG_TIMEOUT_MS)
    let context: BrowserContext | undefined
    try {
      context = await playwright.chromium.launchPersistentContext('', {
        baseURL,
        args: SOFTWARE_WEBGPU_ARGS,
      })
      const page = await context.newPage()
      const replay = recordReplayRequests(page)
      await start(page)
      const desktop = await loadDesktopModule(page)

      await command(page, `${Shell.BinDash} -c 'echo no-replay-dash'`, 'no-replay-dash')
      await command(page, `${Shell.BinBash} -c 'echo no-replay-bash'`, 'no-replay-bash')
      expect(replay).toEqual([])

      const compiled = optionalCompiledBinary(TRIANGLE_ENV)
      const bytes = compiled ?? (await gpuGuest())
      await installBinary(page, GPU_GUEST_PATH, bytes)
      const mark = compiled ? Color.TriangleFill : Color.GpuGreen

      await verifyWaylandWindowFromShell(
        page,
        `${Shell.BinDash} -c '${GPU_GUEST_PATH}'`,
        mark,
        Boolean(compiled),
      )
      await verifyWaylandWindowFromShell(
        page,
        `${Shell.BinBash} -c '${GPU_GUEST_PATH}'`,
        mark,
        Boolean(compiled),
      )

      expect(replay.length).toBeGreaterThan(0)
      await verifyDesktopIdle(page, desktop)
    } finally {
      await context?.close()
    }
  })
})

test.describe('mobile touch Ctrl+C in shells', () => {
  test.use({ hasTouch: true, viewport: MobileViewport })

  test('touch Ctrl-C interrupts interactive dash -i and bash -i and recovers the prompt', async ({
    page,
  }) => {
    test.setTimeout(LONG_TIMEOUT_MS)
    await open(page)
    await waitForPrompt(page, Prompt.Launcher)
    const keysGroup = page.getByRole('group', { name: 'Terminal keys' })
    const ctrlC = keysGroup.getByRole('button', { name: 'Ctrl-C', exact: true })
    const termInput = page.getByLabel('Waffle OS terminal', { exact: true })
    await expect(keysGroup).toBeVisible()

    const cases = [
      { cmd: Shell.Dash, prompt: Prompt.Dash, tag: 'M_DASH' },
      { cmd: Shell.Bash, prompt: Prompt.Bash, tag: 'M_BASH' },
    ] as const

    for (const entry of cases) {
      await submit(page, `${entry.cmd} -i`)
      await waitForPrompt(page, entry.prompt)
      await startLiveCat(page, entry.tag)
      await ctrlC.tap()
      await expect(termInput).toBeFocused()
      await waitForPrompt(page, entry.prompt)
      await runInShell(page, `echo ${entry.tag}=$?`, `${entry.tag}=130`, entry.prompt)
      await submit(page, 'exit')
      await waitForPrompt(page, Prompt.Launcher)
    }

    await command(page, 'echo mob-ok', 'mob-ok')
  })
})
