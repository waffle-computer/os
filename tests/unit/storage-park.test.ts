import { test, expect } from 'bun:test'
import { OwnerLossReason, type OwnerLoss, type SharedFilesystemState } from '@waffle-os/runtime'
import { HaltReason, Phase, Remedy, type State } from '../../src/session/state'
import { StorageCode } from '../../src/session/storage'
import { fixture } from './fixture'

const SUPERSEDED = 'Waffle OS ran in another tab; restarted from its saved disk.'

function storage(harness: ReturnType<typeof fixture>, state: SharedFilesystemState) {
  harness.options.at(-1)!.filesystem!.onStateChange!(state)
}

function settled(harness: ReturnType<typeof fixture>, done: (state: State) => boolean) {
  const seen: State[] = []
  const reached = Promise.withResolvers<State[]>()
  harness.session.onChange = (state) => {
    seen.push(state)
    if (!state.closing && done(state)) reached.resolve(seen)
  }
  return reached.promise
}

function lose(harness: ReturnType<typeof fixture>, loss: OwnerLoss) {
  harness.fs.ownershipLost = true
  harness.fs.onOwnershipLost!(loss)
}

test('parked mirrors the filesystem and keeps the boot across a reattach in place', async () => {
  const harness = fixture()
  await harness.session.open()
  const { bootId } = harness.session.state
  expect(harness.session.state.parked).toBe(false)

  storage(harness, { status: 'ready', parked: true })
  expect(harness.session.state).toMatchObject({ phase: Phase.Ready, parked: true, bootId })

  storage(harness, { status: 'ready', parked: false })
  expect(harness.session.state).toMatchObject({ phase: Phase.Ready, parked: false, bootId })
  expect(harness.boots).toHaveLength(1)
  await harness.session.close()
})

test('a superseded runtime closes, then boots again from the saved disk with the restart message', async () => {
  const harness = fixture()
  await harness.session.open()
  const { bootId } = harness.session.state
  storage(harness, { status: 'ready', parked: true })
  const states = settled(harness, (state) => state.phase === Phase.Ready)

  lose(harness, { reason: OwnerLossReason.Superseded, message: 'Another owner wrote it' })
  const seen = await states

  const phases = seen.filter((state) => !state.closing).map((state) => state.phase)
  expect(phases).toEqual([Phase.Closed, Phase.Booting, Phase.Ready])
  expect(seen.find((state) => state.phase === Phase.Closed && !state.closing)).toMatchObject({
    haltReason: HaltReason.Superseded,
    message: SUPERSEDED,
  })
  expect(seen.find((state) => state.phase === Phase.Booting)).toMatchObject({
    message: SUPERSEDED,
  })
  expect(harness.session.state).toMatchObject({ phase: Phase.Ready, message: SUPERSEDED })
  expect(harness.session.state.parked).toBe(false)
  expect(harness.session.state.bootId).not.toBe(bootId)
  expect(harness.boots).toHaveLength(2)
  expect(harness.options).toHaveLength(2)
  // A runtime that lost its storage has nothing to flush.
  expect(harness.events).not.toContain('flush')
  await harness.session.close()
})

test('a superseded reboot ignores the loss its disposal reports, and fails if the page stays held', async () => {
  const harness = fixture()
  await harness.session.open()
  harness.runtime.dispose = async () => {
    throw new Error('Workspace waffle-os was opened by another owner while this page was parked')
  }
  const create = harness.platform.createRuntime
  harness.platform.createRuntime = () => {
    throw new Error('A live page runtime already owns this page')
  }
  const states = settled(harness, (state) => state.phase === Phase.Failed)
  lose(harness, { reason: OwnerLossReason.Superseded, message: 'Another owner wrote it' })
  const seen = await states
  expect(seen.find((state) => state.phase === Phase.Closed && !state.closing)).toMatchObject({
    haltReason: HaltReason.Superseded,
    message: SUPERSEDED,
  })
  expect(harness.session.state.message).toContain('already owns this page')
  expect(harness.boots).toHaveLength(1)
  harness.platform.createRuntime = create
})

for (const reason of [OwnerLossReason.StorageLost, OwnerLossReason.Fault]) {
  test(`${reason} fails with the loss's code and text, and never takes over`, async () => {
    const harness = fixture()
    let takeovers = 0
    const request = harness.platform.requestTakeover
    harness.platform.requestTakeover = (...args) => {
      takeovers++
      return request(...args)
    }
    await harness.session.open()
    const detail = 'The workspace volume is gone'
    const states = settled(harness, (state) => state.phase === Phase.Failed)
    lose(harness, { reason, message: detail })
    const seen = await states

    expect(harness.session.state).toMatchObject({
      phase: Phase.Failed,
      code: StorageCode.OwnerLost,
      detail,
      remedy: Remedy.Retry,
    })
    expect(harness.session.state.message).toContain(detail)
    expect(seen.map((state) => state.phase)).not.toContain(Phase.Busy)
    expect(seen.map((state) => state.phase)).not.toContain(Phase.Booting)
    expect(harness.events).not.toContain('flush')
    expect(harness.events.at(-1)).toBe('dispose')
    expect(harness.boots).toHaveLength(1)
    expect(takeovers).toBe(0)

    // Retry boots a fresh runtime from what is stored.
    harness.fs.ownershipLost = false
    await harness.session.open()
    expect(harness.session.state.phase).toBe(Phase.Ready)
    expect(harness.boots).toHaveLength(2)
    await harness.session.close()
  })
}
