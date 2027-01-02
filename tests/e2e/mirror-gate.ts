import { expect, type Page } from '@playwright/test'
import type { MirroredTerminalOffer } from '../../src/session/session'
import { ShellReadiness } from '../../src/session/shell-startup'
import type { MirrorDisplay } from '../../src/session/terminal-display'
import { RecoveryBanner } from '../../src/ui/recovery'
import { confirmBar, current, type Fixture, halted, mirrorReady } from './workspace'

interface Hold {
  rejoin?: boolean
  lag?: boolean
  extra?: boolean
}

/** Let every intermediate frame run. Hold the start's final acknowledgement, even on an idle grid. */
function intercept(session: Fixture, { rejoin, lag, extra }: Hold) {
  const release = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const changed = session.onChange!
  const output = session.output
  const grant = session.mirrors?.console
  let restoreDisplay = () => {}
  let previous: AbortSignal | undefined
  let parser: AbortSignal | undefined
  let checkpoint = false
  let split = false
  const entered = Promise.withResolvers<void>()
  const held = Promise.withResolvers<number>()
  const boundary = Promise.withResolvers<{ initialCurrent: boolean; generations: number }>()
  const applyFinal = Promise.withResolvers<void>()
  let start: { isCurrent: boolean; generation: number } | undefined

  async function deliver(
    apply: MirrorDisplay['frame'],
    ...args: Parameters<MirrorDisplay['frame']>
  ) {
    const [frame, signal] = args
    if (lag && !previous) {
      previous = signal
      held.resolve(frame.at + frame.bytes.byteLength)
      await resume.promise
    }
    if (frame.isCut || frame.state !== undefined) {
      parser = signal
      start = { isCurrent: frame.isCurrent, generation: frame.generation }
      checkpoint =
        Boolean(frame.state?.byteLength) && frame.format === session.platform.terminalFormat
    }
    if (split && start && signal === parser && frame.isCurrent) {
      boundary.resolve({
        initialCurrent: start.isCurrent,
        generations: frame.generation - start.generation,
      })
      await applyFinal.promise
    }
    await apply(frame, signal)
    if (signal !== parser || !frame.isCurrent) return
    entered.resolve()
    await release.promise
  }

  function interceptDisplay(display: MirrorDisplay) {
    const apply = display.frame
    restoreDisplay = () => {
      display.frame = apply
    }
    display.frame = deliver.bind(null, apply.bind(display))
  }

  function interceptOffer(offer: MirroredTerminalOffer) {
    session.onChange = changed
    const open = offer.open
    offer.open = (geometry, display, notify) => {
      offer.open = open
      interceptDisplay(display)
      return open.call(offer, geometry, display, notify)
    }
  }

  if (extra) {
    session.onChange = (state) => {
      const offer = session.mirrors?.extras[0]
      if (offer) interceptOffer(offer)
      changed(state)
    }
  } else {
    if (!output || !('frame' in output)) throw new Error('No Console mirror display')
    if (rejoin) session.output = undefined
    interceptDisplay(output)
  }

  return {
    attach() {
      session.output = output
    },
    held: () => held.promise,
    resume(holdFinal: boolean) {
      split = holdFinal
      resume.resolve()
    },
    beforeFinal: () => boundary.promise,
    applyFinal: () => applyFinal.resolve(),
    applied: () => entered.promise,
    checkpoint: () => checkpoint,
    rotated: () =>
      grant !== undefined &&
      grant === session.mirrors?.console &&
      previous?.aborted &&
      parser !== previous &&
      parser !== undefined &&
      !parser.aborted,
    restore() {
      session.onChange = changed
      restoreDisplay()
      resume.resolve()
      applyFinal.resolve()
      release.resolve()
    },
  }
}

export async function holdMirror(page: Page, options: Hold) {
  const session = await current(page)
  return session.evaluateHandle(intercept, options)
}

interface Rejoin {
  extra?: boolean
  waiting?: () => Promise<void>
  blocked?: () => Promise<void>
}

/** Hiding pauses the same grant. Leave presence, then use Boot to request a fresh one. */
export async function rejoinMirror(page: Page, { extra = false, waiting, blocked }: Rejoin = {}) {
  await using session = await current(page)
  await using changed = await session.evaluateHandle((s, windowed) => {
    const grant = () => (windowed ? s.mirrors?.extras[0] : s.mirrors?.console)
    const before = grant()
    if (!before) throw new Error('No active mirror to release')
    return () => Boolean(grant() && grant() !== before)
  }, extra)
  await session.evaluate((s) => s.close())
  await halted(page)
  expect(await session.evaluate((s) => !s.attached && !s.mirrors)).toBe(true)

  await using gate = await holdMirror(page, { rejoin: !extra, extra })
  try {
    await page.keyboard.press('Enter')
    if (!extra) {
      // Keep the Console display detached until the waiting notice has appeared.
      await expect(confirmBar(page, RecoveryBanner.Following)).toBeVisible()
      await waiting?.()
      await gate.evaluate((g) => g.attach())
    }
    await expectBlocked(page, gate)
    await blocked?.()
  } finally {
    await gate.evaluate((g) => g.restore())
  }
  await mirrorReady(page)
  expect(await changed.evaluate((replaced) => replaced())).toBe(true)
}

type Gate = Awaited<ReturnType<typeof holdMirror>>

/** The final frame has reached the renderer. The attachment must still reject input. */
export async function expectBlocked(page: Page, gate: Gate) {
  await gate.evaluate((g) => g.applied())
  expect(await gate.evaluate((g) => g.checkpoint())).toBe(true)
  await expect(page.getByRole('status')).toHaveText('Following another tab · Connecting…')
}

export async function recoverGap(page: Page, gate: Gate, splitLeader?: Page) {
  await using capture = splitLeader && (await splitCapture(splitLeader))
  try {
    await gate.evaluate((g, holdFinal) => g.resume(holdFinal), Boolean(capture))
    if (capture) await rejectBeforeFinal(page, gate)
  } finally {
    await capture?.evaluate((restore) => restore())
  }
  await expectBlocked(page, gate)
  expect(await gate.evaluate((g) => g.rotated())).toBe(true)
}

/** After the actual capture, queue two effective grids before the kernel returns its answer. */
async function splitCapture(leader: Page) {
  const session = await current(leader)
  return session.evaluateHandle((s) => {
    const display = s.output
    if (!display || !('serialize' in display)) throw new Error('Missing local display')
    const serialize = display.serialize
    const restore = () => {
      display.serialize = serialize
    }
    display.serialize = (position) => {
      const state = serialize.call(display, position)
      if (!state) return state
      restore()
      s.resize(position.cols, position.rows + 1)
      s.resize(position.cols, position.rows)
      return state
    }
    return restore
  })
}

async function rejectBeforeFinal(page: Page, gate: Gate) {
  // Both size changes belong to the same answer. The state frame has already been applied.
  expect(await gate.evaluate((g) => g.beforeFinal())).toEqual({
    initialCurrent: false,
    generations: 2,
  })
  expect(await gate.evaluate((g) => g.checkpoint())).toBe(true)
  await expect(page.getByRole('status')).toHaveText('Following another tab · Connecting…')
  await page.keyboard.press('x')
  // The inert field may discard the DOM key. Exercise the attachment's input guard as well.
  await using session = await current(page)
  expect(await session.evaluate((s) => s.console.readiness)).toBe(ShellReadiness.Starting)
  await session.evaluate((s) => s.writeInput(new TextEncoder().encode('y')))
  await gate.evaluate((g) => g.applyFinal())
}
