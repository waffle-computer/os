import { test, expect } from 'bun:test'
import {
  BootOutcomeKind,
  OwnerLossReason,
  type OwnerLoss,
  type Runtime,
  type SharedFilesystemState,
} from '@waffle-os/runtime'
import { PresenceRole } from '@waffle-os/runtime/workspaces'
import { HaltReason, Phase, Remedy, type State } from '../../src/session/state'
import { StorageCode } from '../../src/session/storage'
import { fixture } from './fixture'

const SUPERSEDED = 'Waffle OS ran in another tab; restarted from its saved disk.'
const SUPERSEDED_LOSS = { reason: OwnerLossReason.Superseded, message: 'Another owner wrote it' }
/** Generous: a close that waits on a parked gate never settles at all. */
const HANG_CAP_MS = 10_000
const TEST_TIMEOUT_MS = 30_000
const Outcome = { Settled: 'settled', Hung: 'hung' } as const

type Harness = ReturnType<typeof fixture>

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

/** As the runtime's `failOwner`: mark the loss, report a failed state, then call the handler. */
function lose(harness: Harness, loss: OwnerLoss, handler = harness.fs.onOwnershipLost!) {
  harness.fs.ownershipLost = true
  storage(harness, { status: 'failed', error: new Error(loss.message) })
  handler(loss)
}

async function settles(task: Promise<unknown>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const hung = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(Outcome.Hung), HANG_CAP_MS)
  })
  try {
    return await Promise.race([task.then(() => Outcome.Settled), hung])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Park the runtime with a checkpoint held at its closed disk gate. As in the runtime, only the
 * runtime's disposal ends that wait.
 */
function parkWithHeldWrite(harness: Harness) {
  harness.fs.state = { status: 'ready', parked: true }
  storage(harness, { status: 'ready', parked: true })
  const gate = Promise.withResolvers<void>()
  const dispose = harness.runtime.dispose
  harness.runtime.dispose = async () => {
    gate.reject(new Error('ECANCELED: parked waits ended'))
    return dispose()
  }
  harness.fs.flush = async () => {
    harness.events.push('flush')
    await gate.promise
  }
  return harness.session.checkpoint()
}

/** Hold the close's flush until the returned release runs; resolves once the close reached it. */
async function holdCloseFlush(harness: Harness) {
  const reached = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  harness.fs.flush = async () => {
    harness.events.push('flush')
    reached.resolve()
    await release.promise
  }
  harness.boots[0]!.resolveOutcome({ kind: BootOutcomeKind.STOPPED })
  await reached.promise
  return () => release.resolve()
}

/** A distinct runtime object per boot, so a callback can tell which runtime it belongs to. */
function distinctRuntimes(harness: Harness) {
  const create = harness.platform.createRuntime
  harness.platform.createRuntime = (config) => ({ ...create(config) }) as Runtime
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

function closedSuperseded(state: State) {
  return state.phase === Phase.Closed && state.haltReason === HaltReason.Superseded
}

test('a superseded runtime closes, then boots again through presence with the restart message', async () => {
  const harness = fixture()
  await harness.session.open()
  const { bootId } = harness.session.state
  storage(harness, { status: 'ready', parked: true })
  const closed = settled(harness, closedSuperseded)
  lose(harness, SUPERSEDED_LOSS)
  const [presence] = harness.presences
  expect((await closed).at(-1)).toMatchObject({ message: SUPERSEDED })
  // Presence stays joined: it boots again or follows whoever replaced this page.
  expect(presence!.state.role).not.toBe(PresenceRole.Ended)

  const states = settled(harness, (state) => state.phase === Phase.Ready)
  presence!.rejoin()
  const seen = await states
  expect(seen[0]).toMatchObject({ phase: Phase.Booting, message: SUPERSEDED })
  expect(harness.session.state).toMatchObject({ phase: Phase.Ready, message: SUPERSEDED })
  expect(harness.session.state.parked).toBe(false)
  expect(harness.session.state.bootId).not.toBe(bootId)
  expect(harness.boots).toHaveLength(2)
  expect(harness.presences).toHaveLength(1)
  // A runtime that lost its storage has nothing to flush.
  expect(harness.events).not.toContain('flush')
  await harness.session.close()
})

test('a superseded page follows the tab that replaced it', async () => {
  const harness = fixture()
  await harness.session.open()
  const closed = settled(harness, closedSuperseded)
  lose(harness, { reason: OwnerLossReason.Superseded, message: 'Another owner wrote it' })
  await closed
  const [presence] = harness.presences
  presence!.rejoin(false)
  presence!.follow()
  expect(harness.session.state.phase).toBe(Phase.Following)
  expect(harness.boots).toHaveLength(1)
  await harness.session.close()
  expect(presence!.state.role).toBe(PresenceRole.Ended)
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
  const closed = settled(harness, closedSuperseded)
  lose(harness, SUPERSEDED_LOSS)
  await closed
  const failed = settled(harness, (state) => state.phase === Phase.Failed)
  harness.presences[0]!.rejoin()
  await failed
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
    // Presence would boot again on a lost volume; the session leaves it to show the failure.
    expect(harness.presences[0]!.state.role).toBe(PresenceRole.Ended)

    // Retry boots a fresh runtime from what is stored.
    harness.fs.ownershipLost = false
    await harness.session.open()
    expect(harness.session.state.phase).toBe(Phase.Ready)
    expect(harness.boots).toHaveLength(2)
    await harness.session.close()
  })
}

test("a loss shows no Ready state carrying the runtime's raw error first", async () => {
  const harness = fixture()
  await harness.session.open()
  const message = 'Workspace waffle-os was opened by another owner while this page was parked'
  const states = settled(harness, closedSuperseded)
  lose(harness, { reason: OwnerLossReason.Superseded, message })
  const seen = await states
  expect(seen.some((state) => state.phase === Phase.Ready && state.message === message)).toBe(false)
  await harness.session.close()
})

test(
  'closing a parked session ends its parked waits instead of hanging on them',
  async () => {
    const harness = fixture()
    await harness.session.open()
    const checkpoint = parkWithHeldWrite(harness)

    expect(await settles(harness.session.close())).toBe(Outcome.Settled)
    expect(await checkpoint).toMatchObject({ ok: false })
    expect(harness.session.state).toMatchObject({
      phase: Phase.Closed,
      haltReason: HaltReason.PowerOff,
      synced: false,
    })
    // Only the held checkpoint flushed: the park already saved what the disk keeps.
    expect(harness.events.filter((event) => event === 'flush')).toHaveLength(1)
    expect(harness.events).toContain('forceStop')
  },
  TEST_TIMEOUT_MS,
)

test(
  'init exiting while parked closes without waiting on the parked disk',
  async () => {
    const harness = fixture()
    await harness.session.open()
    const checkpoint = parkWithHeldWrite(harness)
    const closed = settled(harness, (state) => state.phase === Phase.Closed)

    harness.boots[0]!.resolveOutcome({ kind: BootOutcomeKind.STOPPED })
    expect(await settles(closed)).toBe(Outcome.Settled)
    expect(await checkpoint).toMatchObject({ ok: false })
    expect(harness.session.state).toMatchObject({ haltReason: HaltReason.Stopped, synced: false })
    expect(harness.events.filter((event) => event === 'flush')).toHaveLength(1)
  },
  TEST_TIMEOUT_MS,
)

test('a superseded loss during a close the session did not choose reboots from disk', async () => {
  const harness = fixture()
  await harness.session.open()
  const { bootId } = harness.session.state
  const closed = settled(harness, (state) => state.phase === Phase.Closed)

  const release = await holdCloseFlush(harness)
  lose(harness, SUPERSEDED_LOSS)
  release()
  expect((await closed).at(-1)).toMatchObject({ haltReason: HaltReason.Superseded })
  const [presence] = harness.presences
  expect(presence!.state.role).not.toBe(PresenceRole.Ended)

  const ready = settled(harness, (state) => state.phase === Phase.Ready)
  presence!.rejoin()
  await ready
  expect(harness.session.state).toMatchObject({ phase: Phase.Ready, message: SUPERSEDED })
  expect(harness.session.state.bootId).not.toBe(bootId)
  await harness.session.close()
})

test('a storage-lost loss during a close the session did not choose fails with its code', async () => {
  const harness = fixture()
  await harness.session.open()
  const ended = settled(harness, (state) => state.phase !== Phase.Booting)

  const release = await holdCloseFlush(harness)
  const detail = 'The workspace volume is gone'
  lose(harness, { reason: OwnerLossReason.StorageLost, message: detail })
  release()
  await ended

  expect(harness.session.state).toMatchObject({
    phase: Phase.Failed,
    code: StorageCode.OwnerLost,
    detail,
    remedy: Remedy.Retry,
  })
  expect(harness.options).toHaveLength(1)
})

test('a loss during a requested close stays closed and shows the loss', async () => {
  const harness = fixture()
  await harness.session.open()
  const close = harness.session.close()
  lose(harness, SUPERSEDED_LOSS)
  await close
  await Bun.sleep(0)

  expect(harness.session.state).toMatchObject({
    phase: Phase.Closed,
    haltReason: HaltReason.PowerOff,
    message: SUPERSEDED_LOSS.message,
    synced: false,
  })
  expect(harness.options).toHaveLength(1)
  expect(harness.events).not.toContain('flush')
})

test('a loss reported while a failed boot disposes its runtime decides the outcome', async () => {
  const harness = fixture()
  const ready = harness.fs.ready
  const dispose = harness.runtime.dispose
  // The gate fails the boot's first request before the runtime reports why.
  harness.fs.ready = async () => {
    throw new Error('Filesystem owner was terminated or replaced')
  }
  harness.runtime.dispose = async () => {
    harness.fs.ready = ready
    harness.runtime.dispose = dispose
    lose(harness, SUPERSEDED_LOSS)
    return dispose()
  }
  const states = settled(harness, (state) => state.phase === Phase.Ready)
  await harness.session.open()
  const seen = await states

  // The failed start ended that presence; recovery joined a fresh one.
  expect(harness.presences).toHaveLength(2)
  expect(seen.find((state) => state.phase === Phase.Closed)).toMatchObject({
    haltReason: HaltReason.Superseded,
  })
  expect(seen.map((state) => state.phase)).not.toContain(Phase.Failed)
  expect(harness.session.state).toMatchObject({ phase: Phase.Ready, message: SUPERSEDED })
  expect(harness.options).toHaveLength(2)
  await harness.session.close()
})

test('a loss while booting closes the boot and boots again from disk', async () => {
  const harness = fixture()
  const ready = harness.fs.ready
  const held = Promise.withResolvers<void>()
  const reached = Promise.withResolvers<void>()
  harness.fs.ready = async () => {
    harness.fs.ready = ready
    reached.resolve()
    await held.promise
  }
  const states = settled(harness, (state) => state.phase === Phase.Ready)
  const opening = harness.session.open()
  await reached.promise
  expect(harness.session.state.phase).toBe(Phase.Booting)

  lose(harness, SUPERSEDED_LOSS)
  held.reject(new Error('Filesystem owner was terminated or replaced'))
  await opening
  const seen = await states

  expect(seen.find((state) => state.phase === Phase.Closed && !state.closing)).toMatchObject({
    haltReason: HaltReason.Superseded,
  })
  expect(harness.session.state).toMatchObject({ phase: Phase.Ready, message: SUPERSEDED })
  expect(harness.options).toHaveLength(2)
  expect(harness.boots).toHaveLength(1)
  await harness.session.close()
})

test('callbacks from a runtime the session already let go change nothing', async () => {
  const harness = fixture()
  distinctRuntimes(harness)
  await harness.session.open()
  const first = harness.options[0]!.filesystem!.onStateChange!
  const firstLoss = harness.fs.onOwnershipLost!
  await harness.session.close()
  await harness.session.open()
  const { bootId } = harness.session.state

  first({ status: 'ready', parked: true })
  first({ status: 'failed', error: new Error('stale') })
  firstLoss(SUPERSEDED_LOSS)
  await Bun.sleep(0)

  expect(harness.session.state).toMatchObject({ phase: Phase.Ready, parked: false, bootId })
  expect(harness.session.state.message).toBeUndefined()
  expect(harness.options).toHaveLength(2)
  await harness.session.close()
})
