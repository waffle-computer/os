import { test, expect } from 'bun:test'
import { BootOutcomeKind, OwnerLossReason, VfsError, type VfsErrorCode } from '@waffle-os/runtime'
import { HaltReason, Phase, type State } from '../../src/session/state'
import { StorageCode } from '../../src/session/storage'
import { fixture } from './fixture'

type Harness = ReturnType<typeof fixture>

const DISPOSE_FAILURE = 'The workspace lock would not let go'
const CLOSE_FAILURE = 'Could not close the workspace.'

/** Hold the next disposal; it fails once released. Resolves with the release once it began. */
function holdFailingDispose(harness: Harness) {
  const reached = Promise.withResolvers<() => void>()
  const held = Promise.withResolvers<void>()
  harness.runtime.dispose = async () => {
    reached.resolve(() => held.resolve())
    await held.promise
    throw new Error(DISPOSE_FAILURE)
  }
  return reached.promise
}

/** Close the session from its own change handler the `nth` time it shows Booting. */
function closeOnBooting(harness: Harness, nth: number) {
  const seen: State[] = []
  const closed = Promise.withResolvers<void>()
  let booting = 0
  harness.session.onChange = (state) => {
    seen.push(state)
    if (state.phase !== Phase.Booting || ++booting !== nth) return
    void harness.session.close().then(closed.resolve)
  }
  return { seen, closed: closed.promise }
}

/** Fail the next filesystem readiness check with a storage error. */
function failReadyOnce(harness: Harness, code: VfsErrorCode, message: string) {
  const ready = harness.fs.ready.bind(harness.fs)
  harness.fs.ready = async () => {
    harness.fs.ready = ready
    throw new VfsError(code, 'waffle-vfs-opfs', message)
  }
}

function expectClosedWithoutBooting(harness: Harness, seen: readonly State[]) {
  expect(harness.session.state.phase).toBe(Phase.Closed)
  expect(harness.options).toHaveLength(1)
  expect(seen.filter((state) => state.phase === Phase.Ready)).toHaveLength(0)
}

test('a close that aborts a boot reports the boot runtime failing to let go', async () => {
  const harness = fixture()
  const ready = Promise.withResolvers<void>()
  const reached = Promise.withResolvers<void>()
  harness.fs.ready = async () => {
    reached.resolve()
    await ready.promise
  }
  harness.runtime.dispose = async () => {
    throw new Error(DISPOSE_FAILURE)
  }
  const opening = harness.session.open()
  await reached.promise

  const closing = harness.session.close()
  ready.reject(new Error('The boot was cancelled'))
  await opening
  await closing

  expect(harness.session.state).toMatchObject({ phase: Phase.Closed, synced: false })
  expect(harness.session.state.message).toContain(CLOSE_FAILURE)
  expect(harness.session.state.message).toContain(DISPOSE_FAILURE)
})

test('a close during a reset reports the reset runtime failing to let go', async () => {
  const harness = fixture()
  await harness.session.open()
  const disposing = holdFailingDispose(harness)
  const resetting = harness.session.resetHome()
  const release = await disposing

  const closing = harness.session.close()
  release()
  await resetting
  await closing

  expect(harness.session.state).toMatchObject({ phase: Phase.Closed, synced: false })
  expect(harness.session.state.message).toContain(CLOSE_FAILURE)
  expect(harness.options).toHaveLength(1)
})

test('a close the reset reboot prompts stops that reboot', async () => {
  const harness = fixture()
  await harness.session.open()
  const { seen, closed } = closeOnBooting(harness, 1)

  await harness.session.resetHome()
  await closed

  expectClosedWithoutBooting(harness, seen)
})

test('a close the handoff retry prompts stops that retry', async () => {
  const harness = fixture()
  failReadyOnce(harness, StorageCode.HandoffTimeout, 'still held after handoff')
  const { seen, closed } = closeOnBooting(harness, 2)

  await harness.session.open()
  await closed

  expectClosedWithoutBooting(harness, seen)
})

const SUPERSEDED_LOSS = { reason: OwnerLossReason.Superseded, message: 'Another owner wrote it' }

/** As the runtime when another tab wrote the workspace under this page's running session. */
function supersede(harness: Harness) {
  harness.fs.ownershipLost = true
  harness.fs.onOwnershipLost!(SUPERSEDED_LOSS)
}

test('a close the superseded state prompts keeps the session from booting again', async () => {
  const harness = fixture()
  await harness.session.open()
  const closed = Promise.withResolvers<void>()
  harness.session.onChange = (state) => {
    if (state.closing || state.haltReason !== HaltReason.Superseded) return
    void harness.session.close().then(closed.resolve)
  }

  supersede(harness)
  await closed.promise
  await Bun.sleep(0)
  expect(harness.session.state.phase).toBe(Phase.Closed)
  expect(harness.options).toHaveLength(1)
})

for (const [name, leave] of [
  ['close', (harness: Harness) => harness.session.close()],
  ['release', (harness: Harness) => harness.session.releaseWorkspace()],
] as const) {
  test(`a user ${name} during a close the session did not choose stays closed after a loss`, async () => {
    const harness = fixture()
    await harness.session.open()
    const flushing = Promise.withResolvers<void>()
    const flushed = Promise.withResolvers<void>()
    harness.fs.flush = async () => {
      flushing.resolve()
      await flushed.promise
    }
    harness.boots[0]!.resolveOutcome({ kind: BootOutcomeKind.STOPPED })
    await flushing.promise

    supersede(harness)
    const closing = leave(harness)
    // It joins the close in flight rather than wrapping it.
    expect(leave(harness)).toBe(closing)
    flushed.resolve()
    await closing
    await Bun.sleep(0)
    expect(harness.session.state).toMatchObject({
      phase: Phase.Closed,
      haltReason: HaltReason.Stopped,
      message: SUPERSEDED_LOSS.message,
    })
    expect(harness.options).toHaveLength(1)
    expect(harness.presences.every((presence) => presence.left)).toBe(true)
  })
}

for (const [name, reenter] of [
  ['close', (harness: Harness) => harness.session.close()],
  ['release', (harness: Harness) => harness.session.releaseWorkspace()],
] as const) {
  test(`a ${name} the releasing state prompts joins the release`, async () => {
    const harness = fixture()
    await harness.session.open()
    harness.runtime.dispose = async () => {
      throw new Error(DISPOSE_FAILURE)
    }
    let entered = false
    let reentered: Promise<void> | undefined
    const ends: State[] = []
    harness.session.onChange = (state) => {
      if (state.phase === Phase.Closed && !state.closing) ends.push(state)
      if (!state.releasing || entered) return
      entered = true
      reentered = reenter(harness)
    }

    await harness.session.releaseWorkspace()
    await reentered
    await Bun.sleep(0)
    expect(ends).toHaveLength(1)
    expect(harness.events.filter((event) => event === 'flush')).toHaveLength(1)
    expect(harness.session.state.phase).toBe(Phase.Closed)
    expect(harness.session.state.message).toContain(CLOSE_FAILURE)
  })
}

test('a close in the same turn as an erase erases nothing', async () => {
  const harness = fixture()
  failReadyOnce(harness, StorageCode.CorruptDisk, 'extent files, no meta')
  await harness.session.open()
  expect(harness.session.state.code).toBe(StorageCode.CorruptDisk)

  const erasing = harness.session.eraseWorkspace()
  await harness.session.close()
  await erasing
  expect(harness.events.filter((event) => event.startsWith('erase'))).toHaveLength(0)
  expect(harness.session.state.phase).toBe(Phase.Closed)
  expect(harness.options).toHaveLength(1)
})

test('a release returns the close in flight to every caller', async () => {
  const harness = fixture()
  await harness.session.open()
  const releasing = harness.session.releaseWorkspace()
  expect(harness.session.releaseWorkspace()).toBe(releasing)
  expect(harness.session.close()).toBe(releasing)
  await releasing
  expect(harness.session.state).toMatchObject({
    phase: Phase.Closed,
    haltReason: HaltReason.Released,
  })
})
