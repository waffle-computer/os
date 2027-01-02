import { expect, type Page } from '@playwright/test'
import { LayoutMode } from '../../src/wm'
import { screen, submit } from './console'
import {
  expectNoWaylandLeaks,
  FIRST_TERMINAL,
  focusWindow,
  loadDesktopModule,
  openTerminalWindow,
  setLayout,
  windowFrame,
} from './desktop'
import { launchClient, openLiveDesktop } from './live-replacement-wayland'
import { current, sessionState } from './workspace'

const SCRIPT = '/tmp/live.sh'
const FIRST = '/tmp/first'
const SECOND = '/tmp/second'
const RUNS = '/tmp/runs'
const COMMAND = `echo $$ >>${RUNS}; echo $$`
const PROMPT = '❯'
const SCROLL_TO_TOP_PX = -4000

// Source this in the interactive Bash. Each gate splits a euro sign between PTY writes.
// Hold a second read open until Enter so any extra cursor report is visible to the guest.
const WORKLOAD = String.raw`printf '\033[2J\033[Hhistory %s\n' "$$"
printf '\n%.0s' {1..48}
printf 'live %s\n' "$$"
printf 'row %d\n' 1 2
printf 'row 3 \342'
until [ -e ${FIRST} ]; do sleep 0.1; done
printf '\202\254\n'
printf 'row %d\n' 4 5
printf 'row 6 \342'
until [ -e ${SECOND} ]; do sleep 0.1; done
printf '\202\254\n'
printf 'row %d\n' 7 8
IFS= read -rsd R -p $'\033[6n' answer
printf 'reply %s\n' "${'$'}{answer#$'\033'}"
IFS= read -rs tail
printf 'extra %d\n' "${'$'}{#tail}"
`

type Step = (advance: () => Promise<void>) => Promise<void>

async function startStream(page: Page) {
  const owner = await current(page)
  const write = (path: string, text = '') =>
    owner.evaluate((s, file) => s.runtime.filesystem.writeFile(file.path, file.text), {
      path,
      text,
    })
  await write(SCRIPT, WORKLOAD)
  await submit(page, `. ${SCRIPT}`)
  await expect.poll(() => screen(page)).toMatch(/live \d+\nrow 1\nrow 2\nrow 3$/)
  const paused = await screen(page)
  const pid = paused.match(/live (\d+)/)![1]!
  const bottom = paused.split('\n').length
  const rows = Array.from({ length: 8 }, (_, i) => `row ${i + 1}${(i + 1) % 3 === 0 ? ' €' : ''}`)
  const lines = async () => (await screen(page)).trimStart().split('\n')
  const header = [`live ${pid}`]
  const partial = (n: number) => header.concat(rows.slice(0, n - 1), `row ${n}`)
  expect(await lines()).toEqual(partial(3))
  const complete = header.concat(rows, `reply [${bottom};1`)
  return {
    pid,
    async advance(first: boolean) {
      await write(first ? FIRST : SECOND)
      const expected = first ? partial(6) : complete
      await expect.poll(async () => (await lines()).at(-1)).toBe(expected.at(-1))
      expect(await lines()).toEqual(expected)
    },
    async finish() {
      await page.keyboard.press('Enter')
      const answered = complete.concat('extra 0')
      await expect.poll(async () => (await lines()).at(-1)).toBe(PROMPT)
      expect(await lines()).toEqual(answered.concat('~', PROMPT))
      await submit(page, COMMAND)
      await expect
        .poll(lines)
        .toEqual(answered.concat('~', `${PROMPT} ${COMMAND}`, pid, '~', PROMPT))
      expect(await owner.evaluate((s, path) => s.runtime.filesystem.readText(path), RUNS)).toBe(
        `${pid}\n`,
      )
    },
  }
}

/** Run each step after the split byte and before resuming input. Only the driver provisions clients. */
export async function runLiveReplacement(page: Page, step: Step) {
  const probe = await openLiveDesktop(page)
  const desktop = await loadDesktopModule(page)
  const session = await current(page)
  const retained = await session.evaluateHandle(({ runtime, console }) => ({ runtime, console }))
  const boot = (await sessionState(page)).bootId
  expect(boot).toBeDefined()
  await setLayout(page, desktop, LayoutMode.Tiling)
  const client = await launchClient(page, probe)
  const second = await openTerminalWindow(page, desktop)
  expect(second).toBe('terminal-2')
  // Track the terminal root rather than <canvas>: ghostty-webgpu swaps the canvas in place during
  // its async startup GPU handoff and WebGL fallback while keeping the mounted terminal view.
  const terminal = windowFrame(page, second).locator('.ghostty-webgpu')
  const original = await terminal.elementHandle()
  const stream = await startStream(page)
  for (const first of [true, false]) {
    await client.arm()
    await focusWindow(page, desktop, second)
    await step(async () => {
      await Promise.all([stream.advance(first), client.advance(first)])
    })
    await client.sameClient()
    expect(
      await terminal.evaluate((node, saved) => node === saved && node.isConnected, original),
      'same Terminal 2 view',
    ).toBe(true)
    const live = await current(page)
    expect(
      await live.evaluate(
        (s, { owner, saved }) =>
          s === owner && s.runtime === saved.runtime && s.console === saved.console,
        { owner: session, saved: retained },
      ),
      'same session, runtime and console signal',
    ).toBe(true)
    expect((await sessionState(page)).bootId).toBe(boot)
  }
  await stream.finish()
  await terminal.hover()
  await page.mouse.wheel(0, SCROLL_TO_TOP_PX)
  await expect.poll(async () => (await screen(page)).split('\n')).toContain(`history ${stream.pid}`)
  await client.clickAgain()
  await page.locator('.wayland-close').click()
  await expectNoWaylandLeaks(page, desktop)
  await focusWindow(page, desktop, FIRST_TERMINAL)
  await expect.poll(() => screen(page)).toMatch(/~\n❯$/)
}
