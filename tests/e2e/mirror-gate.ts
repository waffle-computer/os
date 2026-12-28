import { expect, type Page } from '@playwright/test'
import type { MirroredTerminalOffer } from '../../src/session/session'
import type { MirrorDisplay } from '../../src/session/terminal-display'
import { current, type Fixture } from './workspace'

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
  const entered = Promise.withResolvers<void>()
  const held = Promise.withResolvers<number>()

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
      checkpoint =
        Boolean(frame.state?.byteLength) && frame.format === session.platform.terminalFormat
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
    resume: () => resume.resolve(),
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
      release.resolve()
    },
  }
}

export async function holdMirror(page: Page, options: Hold) {
  const session = await current(page)
  return session.evaluateHandle(intercept, options)
}

/** The final frame has reached the renderer. The attachment must still reject input. */
export async function expectBlocked(page: Page, gate: Awaited<ReturnType<typeof holdMirror>>) {
  await gate.evaluate((g) => g.applied())
  expect(await gate.evaluate((g) => g.checkpoint())).toBe(true)
  await expect(page.getByRole('status')).toHaveText('Following another tab · Connecting…')
}

export async function recoverGap(page: Page, gate: Awaited<ReturnType<typeof holdMirror>>) {
  await gate.evaluate((g) => g.resume())
  await expectBlocked(page, gate)
  expect(await gate.evaluate((g) => g.rotated())).toBe(true)
}
