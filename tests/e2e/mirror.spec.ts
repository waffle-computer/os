import { expect, type Page } from '@playwright/test'
import type { MirroredTerminalOffer } from '../../src/session/session'
import type { View } from '../../src/terminal/terminal'
import { RecoveryBanner } from '../../src/ui/recovery'
import { ShellMode } from '../../src/shell-mode'
import { command, paste, rendered } from './console'
import { openDesktop, openTerminalWindow, windowFrame } from './desktop'
import { expectBlocked, holdMirror, recoverGap } from './mirror-gate'
import { raw } from './raw'
import {
  confirmBar,
  current,
  type Fixture,
  follower,
  halted,
  mirrorReady,
  open,
  screen,
  shellUrl,
  test,
} from './workspace'

const ESCAPE = '\x1b'
const QUERY = 'v'
const BARRIER = 'z'

async function grid(page: Page) {
  const session = await current(page)
  const { cols, rows } = await session.evaluate((s) => s.geometry)
  const pad = (n: number) => String(n).padStart(3, '0')
  return `size ${pad(cols)}x${pad(rows)}`
}

// The guest prints decimal bytes in raw mode. Wait for the writer to see
// the answer before typing the delimiter, so both parsers have seen the query.
async function query(leader: Page, writer: Page) {
  const wanted = await grid(writer)
  await writer.keyboard.press(QUERY)
  await expect.poll(() => screen(writer)).toMatch(/082\nsize \d+x\d+$/)
  if (writer !== leader) await expect.poll(() => screen(leader)).toMatch(/082\nsize \d+x\d+$/)
  await writer.keyboard.press(BARRIER)
  await expect.poll(() => screen(leader)).toMatch(/122$/)
  const lines = (await screen(leader)).split('CPR\n').at(-1)!.split('\n')
  expect(lines).toHaveLength(4)
  const [before, bytes, after, end] = lines
  expect([before, after, end]).toEqual([wanted, wanted, '122'])
  const report = String.fromCharCode(...bytes!.split(' ').map(Number))
  expect(report[0]).toBe(ESCAPE)
  expect(report.slice(1)).toMatch(/^\[\d+;\d+R$/)
}

async function inputs(page: Page) {
  await page.keyboard.press('ArrowUp')
  await paste(page, 'b')
  await page.keyboard.press('Control+c')
}

async function checkAdmission(page: Page, other: Page) {
  await using replay = await holdMirror(other, { rejoin: true })
  try {
    // Rejoin the existing leader. Without a display the follower has no console yet.
    await other.bringToFront()
    await other.keyboard.press('Enter')
    await expect(confirmBar(other, RecoveryBanner.Following)).toBeVisible()
    await replay.evaluate((gate) => gate.attach())
    await expectBlocked(other, replay)
    await inputs(other)
  } finally {
    await replay.evaluate((gate) => gate.restore())
  }
  await mirrorReady(other)
  await expect.poll(() => screen(other)).toMatch(/082\nsize \d+x\d+\n122$/)
  await inputs(other)
  // Exactly one application cursor, bracketed paste and interrupt after z.
  // A second cursor report from replay would also appear here.
  const keys = Array.from('\x1bOA\x1b[200~b\x1b[201~\x03', (c) =>
    String(c.charCodeAt(0)).padStart(3, '0'),
  ).join(' ')
  await other.keyboard.press(BARRIER)
  const typed = async () => (await screen(page)).split('\n').at(-1)
  await expect.poll(typed).toBe(`122 ${keys} 122`)
}

/** A watched terminal keeps 1 MiB. Six-digit numbers and newlines alone exceed that. The next
 * snapshot includes the query and its answer. Replaying it must send no bytes. */
async function checkLag(page: Page, other: Page) {
  await page.keyboard.press('q')
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
  const field = other.locator('#terminal .ghostty-webgpu-input')
  await using original = await field.elementHandle()
  await using lag = await holdMirror(other, { lag: true })
  try {
    // Block on the echo before the command can produce any of the numbered lines.
    await page.keyboard.type('seq 100000 260000; ./raw')
    await lag.evaluate((gate) => gate.held())
    await page.keyboard.press('Enter')
    await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/260000\nRAW\nsize \d+x\d+$/)
    await query(page, page)
    await recoverGap(other, lag)
    await inputs(other)
  } finally {
    await lag.evaluate((gate) => gate.restore())
  }
  await mirrorReady(other)
  expect(await field.evaluate((current, before) => current !== before, original)).toBe(true)
  await expect.poll(() => screen(other)).toMatch(/260000\nRAW\n[\s\S]*082\nsize \d+x\d+\n122$/)
  await other.keyboard.press(BARRIER)
  await expect.poll(() => screen(page)).toMatch(/\n122 122$/)
}

test('replay admits input in the guest modes and only the leader answers cursor queries', async ({
  page,
}) => {
  test.setTimeout(180_000)
  await open(page)
  const other = await follower(page, shellUrl('/', ShellMode.Console))
  await mirrorReady(other)
  // Hiding can pause an existing grant. Leave the workspace to require a fresh grant.
  const followerSession = await current(other)
  await followerSession.evaluate((s) => s.close())
  await halted(other)
  expect(await followerSession.evaluate((s) => s.attached)).toBe(false)
  await page.bringToFront()
  await raw(page)
  const local = await grid(page)
  await query(page, page)

  await checkAdmission(page, other)
  await checkLag(page, other)
  await other.setViewportSize({ width: 840, height: 540 })
  await rendered(other)
  expect(await grid(other)).not.toBe(local)
  await query(page, other)
  await other.close()
  await page.bringToFront()
  await expect.poll(async () => (await screen(page)).endsWith('122 ' + local)).toBe(true)
  await page.keyboard.press('q')
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
  await command(page, 'echo alive', 'alive')
})

// A parser can acknowledge the last write and be concealed before the browser draws it.
// Sample submitted rows on the selected terminal without delaying its final acknowledgement.
function lagExtra(s: Fixture) {
  const changed = s.onChange!
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const visible = new Set<string>()
  let armed = false
  let restore = () => {}
  function watch(view: View) {
    const apply = view.frame
    let frame = requestAnimationFrame(sample)
    function sample() {
      if (!view.mount.isConnected) return
      frame = requestAnimationFrame(sample)
      if (!view.mount.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return
      for (const line of view.visibleLines()) visible.add(line.trimEnd())
    }
    view.frame = async (item, signal) => {
      if (!armed) return apply.call(view, item, signal)
      armed = false
      entered.resolve()
      await resume.promise
      await apply.call(view, item, signal)
    }
    restore = () => {
      cancelAnimationFrame(frame)
      view.frame = apply
    }
  }
  function intercept(offer: MirroredTerminalOffer) {
    s.onChange = changed
    const open = offer.open
    offer.open = (geometry, display, notify) => {
      offer.open = open
      watch(display as View)
      return open.call(offer, geometry, display, notify)
    }
  }
  s.onChange = (state) => {
    const extra = s.mirrors?.extras[1]
    if (extra) intercept(extra)
    changed(state)
  }
  return {
    arm() {
      armed = true
    },
    held: () => entered.promise,
    resume: () => resume.resolve(),
    saw: (line: string) => visible.has(line),
    restore() {
      s.onChange = changed
      resume.resolve()
      restore()
    },
  }
}

test('a lagging mirror shows the last line of an exiting extra and returns to the first shell', async ({
  page,
}) => {
  test.setTimeout(120_000)
  const desktop = await openDesktop(page)
  await command(page, 'echo first-shell', 'first-shell')
  const other = await follower(page, shellUrl('/', ShellMode.Console))
  await mirrorReady(other)
  await using session = await current(other)
  await using gate = await session.evaluateHandle(lagExtra)
  const mounts = other.locator('#console > .wos-terminal-mount')
  try {
    const extra = await openTerminalWindow(page, desktop)
    await expect(mounts).toHaveCount(2)
    await other.bringToFront()
    await other.keyboard.press('Alt+Shift+KeyL')
    await mirrorReady(other)
    const second = mounts.nth(1)
    await second.click()
    await expect(second.locator('textarea')).toBeFocused()
    await command(other, 'echo second-shell', 'second-shell')
    await expect.poll(() => gate.evaluate((g) => g.saw('second-shell'))).toBe(true)

    // Stop at the echo. The result must only come from the shell, never the typed command.
    await gate.evaluate((g) => g.arm())
    await other.keyboard.type('echo last-$((40+2)); exit')
    await gate.evaluate((g) => g.held())
    await other.keyboard.press('Enter')
    await expect(windowFrame(page, extra)).toHaveCount(0)
    await expect(mounts).toHaveCount(2)
    await gate.evaluate((g) => g.resume())
    await expect(mounts).toHaveCount(1)
    await expect.poll(() => screen(other)).toContain('first-shell')
    await expect(mounts.first().locator('textarea')).toBeFocused()
    await command(other, 'echo alive', 'alive')
    expect(await gate.evaluate((g) => g.saw('last-42'))).toBe(true)
  } finally {
    await gate.evaluate((g) => g.restore())
    await other.close()
  }
})
