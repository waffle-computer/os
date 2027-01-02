import { expect, test } from 'bun:test'
import { HaltReason, Phase } from '../../src/session/state'
import { exitGuestHoldingFlush, fixture } from './fixture'
import { dualFamilyImage } from './fixtures/payloads'

type Harness = ReturnType<typeof fixture>

const CLOSE_FAILURE = 'Could not close the workspace.'
const HOOK_FAILURE = 'The app would not stop'
const STOP_FAILURE = 'The guest would not stop'
const LAZY_FAILURE = 'The lazy paths would not go'
const LEAVE_FAILURE = 'The presence would not leave'
const DISPOSE_FAILURE = 'The workspace lock would not let go'
/** Kills a scenario that spins in microtasks, where no timer of its own could run. */
const FREEZE_CAP_MS = 20_000
const FREEZE_SCENARIO = './tests/unit/close-freeze-scenario.ts'

function failHook({ session }: Harness) {
  session.onStopping = async () => {
    throw new Error(HOOK_FAILURE)
  }
}

/** Fail to unregister the lazy paths of every boot from here on. */
function failLazyPaths({ fs, platform }: Harness) {
  platform.image = dualFamilyImage({ id: 'a' }).image
  const register = fs.registerLazyPaths.bind(fs)
  fs.registerLazyPaths = (spec, materialize) => ({
    ...register(spec, materialize),
    dispose() {
      throw new Error(LAZY_FAILURE)
    },
  })
}

/** Fail to leave every presence joined from here on, after it ended. */
function failLeaving({ platform }: Harness) {
  const join = platform.joinWorkspace
  platform.joinWorkspace = (workspace, options) => {
    const presence = join(workspace, options)
    const leave = presence.leave.bind(presence)
    presence.leave = () => {
      void leave()
      throw new Error(LEAVE_FAILURE)
    }
    return presence
  }
}

function failDisposal({ runtime, events }: Harness) {
  runtime.dispose = () => {
    events.push('dispose')
    throw new Error(DISPOSE_FAILURE)
  }
}

const count = ({ events }: Harness, name: string) => events.filter((event) => event === name).length

/** The close settled: it reports `message`, and neither the runtime nor presence is left. */
function expectClosed(harness: Harness, message: string) {
  const { state } = harness.session
  expect(state).toMatchObject({ phase: Phase.Closed, message, synced: false })
  expect(state.closing).toBeUndefined()
  expect(count(harness, 'dispose')).toBe(harness.options.length)
  expect(harness.presences.every((presence) => presence.left)).toBe(true)
}

for (const [step, fail, reason] of [
  ['stopping hook', failHook, HOOK_FAILURE],
  ['lazy path disposal', failLazyPaths, LAZY_FAILURE],
  ['leave', failLeaving, LEAVE_FAILURE],
  ['runtime disposal', failDisposal, DISPOSE_FAILURE],
] as const) {
  const message = `${CLOSE_FAILURE} ${reason}.`

  test(`a close whose ${step} throws finishes each time, and the page starts again`, async () => {
    const harness = fixture()
    fail(harness)

    for (const boot of [1, 2]) {
      await harness.session.open()
      expect(harness.session.state.phase).toBe(Phase.Ready)
      expect(harness.options).toHaveLength(boot)
      await harness.session.close()
      expectClosed(harness, message)
      // The steps after the failed one still ran.
      expect(count(harness, 'forceStop')).toBe(boot)
      expect(count(harness, 'flush')).toBe(boot)
    }
  })

  test(`a user's close during a guest exit whose ${step} throws joins it`, async () => {
    const harness = fixture()
    fail(harness)
    await harness.session.open()
    const finishFlush = await exitGuestHoldingFlush(harness)

    const closing = harness.session.close()
    const opening = harness.session.open()
    finishFlush()
    await Promise.all([closing, opening])

    expectClosed(harness, message)
    expect(harness.session.state.haltReason).toBe(HaltReason.Stopped)
    expect(harness.options).toHaveLength(1)
  })
}

test('a close reports every step that failed', async () => {
  const harness = fixture()
  failHook(harness)
  failLazyPaths(harness)
  failDisposal(harness)
  failLeaving(harness)
  await harness.session.open()
  await harness.session.close()

  const reasons = [HOOK_FAILURE, LAZY_FAILURE, DISPOSE_FAILURE, LEAVE_FAILURE]
  expectClosed(harness, `${CLOSE_FAILURE} ${reasons.join('. ')}.`)
})

test('a reset whose lazy path disposal throws fails, and the page starts again', async () => {
  const harness = fixture()
  failLazyPaths(harness)
  await harness.session.open()
  await harness.session.resetHome()

  expect(harness.session.state.phase).toBe(Phase.Failed)
  expect(harness.session.state.message).toBe(`${CLOSE_FAILURE} ${LAZY_FAILURE}.`)
  expect(count(harness, 'dispose')).toBe(1)
  await harness.session.open()
  expect(harness.session.state.phase).toBe(Phase.Ready)
})

test('a reset reports both its stopping hook and its forced stop failing', async () => {
  const harness = fixture()
  failHook(harness)
  await harness.session.open()
  harness.boots[0]!.system.forceStop = async () => {
    throw new Error(STOP_FAILURE)
  }
  await harness.session.resetHome()

  expect(harness.session.state).toMatchObject({
    phase: Phase.Failed,
    message: `Could not stop guest before reset. ${HOOK_FAILURE}. ${STOP_FAILURE}.`,
  })
  expect(count(harness, 'dispose')).toBe(1)
})

test('a close during a reset whose lazy path disposal throws finishes', async () => {
  const harness = fixture()
  failLazyPaths(harness)
  await harness.session.open()
  const stopping = Promise.withResolvers<void>()
  harness.session.onStopping = async () => stopping.resolve()
  const resetting = harness.session.resetHome()
  await stopping.promise
  await harness.session.close()
  await resetting

  expectClosed(harness, `${CLOSE_FAILURE} ${LAZY_FAILURE}.`)
})

test('a boot that fails lets the runtime go when its lazy path disposal throws', async () => {
  const harness = fixture()
  failLazyPaths(harness)
  harness.runtime.boot = async () => {
    throw new Error('Init is missing')
  }
  await harness.session.open()

  expect(harness.session.state.phase).toBe(Phase.Failed)
  expect(harness.session.state.message).toBe(`Init is missing. ${CLOSE_FAILURE} ${LAZY_FAILURE}.`)
  expect(count(harness, 'dispose')).toBe(1)
})

test('a listener that throws on a failed save does not stop later saves', async () => {
  const harness = fixture()
  await harness.session.open()
  const flush = harness.fs.sync
  harness.fs.sync = async () => {
    harness.fs.sync = flush
    throw new Error('The disk is full')
  }
  harness.session.onSaveError = () => {
    throw new Error('The status line is gone')
  }
  expect(await harness.session.checkpoint()).toMatchObject({ ok: false })
  expect(await harness.session.checkpoint()).toEqual({ ok: true })
  await harness.session.close()
  expect(harness.session.state).toMatchObject({ phase: Phase.Closed, synced: true })
})

// Presence starts this page again while the failed close is the last thing the session did. A
// wait on that close that never yields to timers would hang this run, so it has its own process.
test(
  'a start that follows a failed close does not freeze the page',
  async () => {
    const scenario = Bun.spawn([process.execPath, 'test', FREEZE_SCENARIO], {
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: FREEZE_CAP_MS,
      killSignal: 'SIGKILL',
    })
    const [output, code] = await Promise.all([
      new Response(scenario.stderr).text(),
      scenario.exited,
    ])
    expect({ code, signal: scenario.signalCode, output }).toMatchObject({ code: 0, signal: null })
    expect(output).toContain(' 2 pass')
  },
  FREEZE_CAP_MS * 2,
)
