import { test, expect } from 'bun:test'
import { BootOutcomeKind, OwnerLossReason, VfsError } from '@waffle-os/runtime'
import { PresenceRole, PresenceWait } from '@waffle-os/runtime/workspaces'
import type { bootImage } from '../../src/session/boot'
import { LEADER_CLOSED_MESSAGE } from '../../src/session/presence'
import { HaltReason, Phase, Remedy, Wait, type State } from '../../src/session/state'
import { StorageCode, WORKSPACE } from '../../src/session/storage'
import { fixture, type FakePresence } from './fixture'

type Harness = ReturnType<typeof fixture>

const OPFS_VFS = 'waffle-vfs-opfs'
const Order = { Leaving: 'leaving', Settled: 'settled', Pending: 'pending' } as const

/** Which comes first: the page asking presence to leave, or `task` settling. */
function first(presence: FakePresence, task: Promise<unknown>) {
  return Promise.race([
    presence.leaveCalled.then(() => Order.Leaving),
    task.then(() => Order.Settled),
  ])
}

/**
 * Whether `task` settled once every queued microtask ran. What is left of a close after its
 * teardown runs on microtasks alone, so one that is still pending waits on something else.
 */
function settledByNextTask(task: Promise<unknown>) {
  const next = new Promise<string>((resolve) => setTimeout(() => resolve(Order.Pending), 0))
  return Promise.race([task.then(() => Order.Settled), next])
}

/** As the runtime: disposing the page's runtime ends its presence before presence tears down. */
function endPresenceOnDispose(harness: Harness, presence: FakePresence) {
  const dispose = harness.runtime.dispose
  harness.runtime.dispose = async () => {
    presence.end()
    return dispose()
  }
}

/** Resolves when the session disposes its runtime. */
function disposal(harness: Harness) {
  const disposed = Promise.withResolvers<void>()
  const dispose = harness.runtime.dispose
  harness.runtime.dispose = async () => {
    disposed.resolve()
    return dispose()
  }
  return disposed.promise
}

/** Fail the next filesystem readiness check with `error`. */
function failReadyOnce(harness: Harness, error: Error) {
  const ready = harness.fs.ready.bind(harness.fs)
  harness.fs.ready = async () => {
    harness.fs.ready = ready
    throw error
  }
}

/** Generous: a runtime the session never disposes keeps the test waiting until this cap. */
const HANG_CAP_MS = 10_000
const TEST_TIMEOUT_MS = 30_000

async function settles(task: Promise<unknown>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const hung = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(Order.Pending), HANG_CAP_MS)
  })
  try {
    return await Promise.race([task.then(() => Order.Settled), hung])
  } finally {
    clearTimeout(timer)
  }
}

const handoffTimeout = () =>
  new VfsError(
    StorageCode.HandoffTimeout,
    OPFS_VFS,
    'OPFS file meta is still held by another handle',
  )

function reached(harness: ReturnType<typeof fixture>, done: (state: State) => boolean) {
  const seen: State[] = []
  const result = Promise.withResolvers<State[]>()
  harness.session.onChange = (state) => {
    seen.push(state)
    if (!state.closing && done(state)) result.resolve(seen)
  }
  return result.promise
}

/** Open with a presence that waits for the test to say who leads. */
async function following(harness: ReturnType<typeof fixture>) {
  harness.presenceControl.autoStart = false
  const opened = harness.session.open()
  // The session joins on its next turn.
  for (let turn = 0; turn < 10 && !harness.presences.length; turn++) await Promise.resolve()
  const presence = harness.presences.at(-1)!
  return { opened, presence }
}

test('a page that finds no leader boots as the leader, waiting on the lock instead of failing', async () => {
  const harness = fixture()
  await harness.session.open()
  expect(harness.session.state.phase).toBe(Phase.Ready)
  expect(harness.presences).toHaveLength(1)
  expect(harness.presences[0]!.workspace).toBe(WORKSPACE)
  expect(harness.presences[0]!.starts).toBe(1)
  expect(harness.options[0]!.filesystem).toMatchObject({ onBusy: 'wait' })
  await harness.session.close()
  expect(harness.presences[0]!.state.role).toBe(PresenceRole.Ended)
})

test('a page follows another tab while it starts and once it runs, without a runtime', async () => {
  const harness = fixture()
  const { opened, presence } = await following(harness)
  expect(harness.session.state.phase).toBe(Phase.Booting)
  presence.follow(PresenceWait.Leader)
  await opened
  expect(harness.session.state).toMatchObject({ phase: Phase.Following, wait: Wait.Leader })
  expect(harness.session.state.message).toContain('starting in another tab')

  presence.follow()
  expect(harness.session.state).toMatchObject({ phase: Phase.Following })
  expect(harness.session.state.wait).toBeUndefined()
  expect(harness.session.state.message).toContain('running in another tab')
  expect(harness.options).toHaveLength(0)
  // Opening again while following changes nothing.
  await harness.session.open()
  expect(harness.presences).toHaveLength(1)
})

test('a follower whose leader closed boots from the saved disk and says so', async () => {
  const harness = fixture()
  const { opened, presence } = await following(harness)
  presence.follow()
  await opened
  const states = reached(harness, (state) => state.phase === Phase.Ready)
  presence.rejoin()
  const seen = await states
  expect(seen[0]).toMatchObject({ phase: Phase.Booting, message: LEADER_CLOSED_MESSAGE })
  expect(harness.session.state).toMatchObject({
    phase: Phase.Ready,
    message: LEADER_CLOSED_MESSAGE,
  })
  expect(harness.boots).toHaveLength(1)
  await harness.session.close()
})

test('another tab that leads mid-boot stops this boot and the page follows it', async () => {
  const harness = fixture()
  const starting = Promise.withResolvers<void>()
  harness.fs.ready = async () => {
    starting.resolve()
    const signal = harness.options[0]!.workspaceOwnership!.signal!
    await new Promise<void>((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason)),
    )
  }
  const disposed = disposal(harness)
  const opened = harness.session.open()
  await starting.promise
  harness.presences[0]!.follow(PresenceWait.Leader)
  await opened
  expect(harness.session.state.phase).toBe(Phase.Following)
  // The aborted boot disposes its runtime on its own turn.
  await disposed
  expect(harness.events).toContain('dispose')
  expect(harness.boots).toHaveLength(0)
  expect(harness.session.state.phase).toBe(Phase.Following)
})

test('a leader of another version is followed with a clear message', async () => {
  const harness = fixture()
  const { opened, presence } = await following(harness)
  presence.follow(PresenceWait.OtherVersion)
  await opened
  expect(harness.session.state).toMatchObject({ phase: Phase.Following, wait: Wait.OtherVersion })
  expect(harness.session.state.message).toContain('different version')
})

test('storage a suspended tab holds shows while booting, and clears once the page leads', async () => {
  const harness = fixture()
  const release = Promise.withResolvers<void>()
  const waiting = Promise.withResolvers<void>()
  const ready = harness.fs.ready.bind(harness.fs)
  harness.fs.ready = async () => {
    waiting.resolve()
    await release.promise
    return ready()
  }
  const opened = harness.session.open()
  await waiting.promise
  harness.presences[0]!.set({ role: PresenceRole.Starting, wait: PresenceWait.SuspendedLeader })
  expect(harness.session.state).toMatchObject({ phase: Phase.Booting, wait: Wait.SuspendedLeader })
  expect(harness.session.state.message).toContain('suspended tab')
  release.resolve()
  await opened
  expect(harness.session.state.phase).toBe(Phase.Ready)
  expect(harness.session.state.wait).toBeUndefined()
  await harness.session.close()
})

test('closing a follower leaves presence and stops', async () => {
  const harness = fixture()
  const { opened, presence } = await following(harness)
  presence.follow()
  await opened
  await harness.session.close()
  expect(harness.session.state.phase).toBe(Phase.Closed)
  expect(presence.state.role).toBe(PresenceRole.Ended)
})

test('presence that fails while following is shown as a failure', async () => {
  const harness = fixture()
  const { opened, presence } = await following(harness)
  presence.follow()
  await opened
  presence.end(new Error('Web Locks failed'))
  expect(harness.session.state).toMatchObject({ phase: Phase.Failed, message: 'Web Locks failed' })
  harness.presenceControl.autoStart = true
  await harness.session.open()
  expect(harness.session.state.message).toBeUndefined()
  expect(harness.session.state.phase).toBe(Phase.Ready)
  expect(harness.presences).toHaveLength(2)
  await harness.session.close()
})

test('closing waits for presence to finish leaving, even after it reported Ended', async () => {
  const harness = fixture()
  await harness.session.open()
  const presence = harness.presences[0]!
  const release = presence.holdLeave()
  endPresenceOnDispose(harness, presence)

  const closing = harness.session.close()
  expect(await first(presence, closing)).toBe(Order.Leaving)
  expect(presence.left).toBe(false)
  release()
  await closing
  expect(presence.left).toBe(true)
  expect(harness.session.state.phase).toBe(Phase.Closed)
})

test('a reset joins presence again only once the old membership finished leaving', async () => {
  const harness = fixture()
  await harness.session.open()
  const presence = harness.presences[0]!
  const release = presence.holdLeave()
  endPresenceOnDispose(harness, presence)

  const resetting = harness.session.resetHome()
  expect(await first(presence, resetting)).toBe(Order.Leaving)
  expect(harness.presences).toHaveLength(1)
  release()
  await resetting
  expect(presence.left).toBe(true)
  expect(harness.presences).toHaveLength(2)
  expect(harness.session.state).toMatchObject({ phase: Phase.Ready, message: 'Home reset.' })
  await harness.session.close()
})

test('a page that cannot join presence fails with the storage code instead of hanging', async () => {
  const harness = fixture()
  harness.platform.joinWorkspace = () => {
    throw new VfsError(StorageCode.Unavailable, OPFS_VFS, 'Web Locks are unavailable')
  }
  await harness.session.open()
  expect(harness.session.state).toMatchObject({
    phase: Phase.Failed,
    code: StorageCode.Unavailable,
  })
  expect(harness.session.state.message).toContain('Web Locks are unavailable')
})

test('closing while a handoff retry waits for presence to leave keeps the session closed', async () => {
  const harness = fixture()
  failReadyOnce(harness, handoffTimeout())
  const opened = harness.session.open()
  const presence = harness.presences[0]!
  const release = presence.holdLeave()
  // The failed start ended presence; the retry is leaving it before joining again.
  await presence.leaveCalled

  const closing = harness.session.close()
  expect(await settledByNextTask(closing)).toBe(Order.Pending)
  release()
  await closing
  await opened
  expect(harness.session.state.phase).toBe(Phase.Closed)
  expect(harness.presences).toHaveLength(1)
  expect(harness.options).toHaveLength(1)
})

test('a start the page abandoned boots again with its plan, without showing a failure', async () => {
  const harness = fixture()
  await harness.session.open()
  harness.presenceControl.abandonStarts = 1
  failReadyOnce(
    harness,
    new Error('The page was hidden while its persistent filesystem was opening'),
  )
  const phases: Phase[] = []
  harness.session.onChange = (state) => phases.push(state.phase)

  await harness.session.resetHome()
  expect(phases).not.toContain(Phase.Failed)
  expect(harness.session.state).toMatchObject({ phase: Phase.Ready, message: 'Home reset.' })
  expect(harness.presences.at(-1)!.starts).toBe(2)
  await harness.session.close()
})

test('a loss from a boot that another tab stopped leaves the page following', async () => {
  const harness = fixture()
  const held = Promise.withResolvers<void>()
  const reached = Promise.withResolvers<void>()
  harness.fs.ready = async () => {
    reached.resolve()
    await held.promise
  }
  const disposed = disposal(harness)
  const opened = harness.session.open()
  await reached.promise
  const presence = harness.presences[0]!
  presence.follow()
  await opened

  harness.fs.ownershipLost = true
  harness.fs.onOwnershipLost!({ reason: OwnerLossReason.StorageLost, message: 'gone' })
  held.reject(new Error('Filesystem owner was terminated or replaced'))
  await disposed
  expect(await settledByNextTask(Promise.resolve())).toBe(Order.Settled)

  expect(harness.session.state.phase).toBe(Phase.Following)
  expect(presence.state.role).toBe(PresenceRole.Follower)
  expect(presence.left).toBe(false)
})

test('closing while an erase waits for the failed presence to leave erases nothing', async () => {
  const harness = fixture()
  failReadyOnce(harness, new VfsError(StorageCode.CorruptDisk, OPFS_VFS, 'extent files, no meta'))
  await harness.session.open()
  expect(harness.session.state.code).toBe(StorageCode.CorruptDisk)
  const release = harness.presences[0]!.holdLeave()

  const erasing = harness.session.eraseWorkspace()
  const closing = harness.session.close()
  release()
  await Promise.all([erasing, closing])
  expect(harness.events).not.toContain(`erase ${WORKSPACE}`)
  expect(harness.session.state.phase).toBe(Phase.Closed)
  expect(harness.presences).toHaveLength(1)
})

test('a reset whose runtime fails to close shows the failure once presence has left', async () => {
  const harness = fixture()
  await harness.session.open()
  const presence = harness.presences[0]!
  const release = presence.holdLeave()
  harness.runtime.dispose = async () => {
    throw new Error('the worker did not stop')
  }

  const resetting = harness.session.resetHome()
  expect(await first(presence, resetting)).toBe(Order.Leaving)
  expect(harness.session.state.phase).toBe(Phase.Resetting)
  release()
  await resetting
  expect(presence.left).toBe(true)
  expect(harness.session.state.phase).toBe(Phase.Failed)
  expect(harness.session.state.message).toContain('the worker did not stop')
  expect(harness.presences).toHaveLength(1)
})

test(
  'a boot that another tab stops just as its image is ready disposes its runtime',
  async () => {
    let follow = () => {}
    // Another tab answers in the turn between the image step finishing and the boot going on.
    const harness = fixture(undefined, async () => {
      queueMicrotask(() => follow())
      return { held: [] } as unknown as Awaited<ReturnType<typeof bootImage>>
    })
    follow = () => harness.presences[0]!.follow()
    const disposed = disposal(harness)

    await harness.session.open()
    expect(harness.session.state.phase).toBe(Phase.Following)
    expect(await settles(disposed)).toBe(Order.Settled)
    expect(harness.boots).toHaveLength(0)
    // Nothing of the stopped boot stays behind to block the next start.
    expect(harness.presences[0]!.state.role).toBe(PresenceRole.Follower)
  },
  TEST_TIMEOUT_MS,
)

const SUPERSEDED_LOSS = { reason: OwnerLossReason.Superseded, message: 'Another owner wrote it' }
const PRESENCE_FAILURE = 'Web Locks failed'

/** As the runtime when another tab wrote the workspace under this page's running session. */
function supersede(harness: Harness) {
  harness.fs.ownershipLost = true
  harness.fs.onOwnershipLost!(SUPERSEDED_LOSS)
}

function isSuperseded(state: State) {
  return state.phase === Phase.Closed && state.haltReason === HaltReason.Superseded
}

/**
 * Boot, then lose the runtime to another tab while disposal ends its presence, as the runtime
 * does. The session closes Superseded and is about to join presence again.
 */
async function supersededWithEndedPresence(harness: Harness) {
  await harness.session.open()
  const presence = harness.presences[0]!
  endPresenceOnDispose(harness, presence)
  harness.presenceControl.autoStart = false
  const closed = reached(harness, isSuperseded)
  supersede(harness)
  await closed
  return presence
}

test('closing a session that recovers from a superseded loss leaves its presence', async () => {
  const harness = fixture()
  await harness.session.open()
  const presence = harness.presences[0]!
  const closed = reached(harness, isSuperseded)
  supersede(harness)
  await closed
  expect(presence.state.role).toBe(PresenceRole.Leader)

  await harness.session.close()
  expect(presence.state.role).toBe(PresenceRole.Ended)
  expect(presence.left).toBe(true)
  expect(harness.session.state.phase).toBe(Phase.Closed)
  expect(harness.options).toHaveLength(1)
})

test('closing while a superseded session waits to join presence again joins nothing', async () => {
  const harness = fixture()
  await harness.session.open()
  const presence = harness.presences[0]!
  const release = presence.holdLeave()
  endPresenceOnDispose(harness, presence)
  const closed = reached(harness, isSuperseded)
  supersede(harness)
  await closed
  // The ended presence is leaving before the session joins again.
  await presence.leaveCalled

  const closing = harness.session.close()
  release()
  await closing
  await Bun.sleep(0)
  expect(harness.presences).toHaveLength(1)
  expect(harness.options).toHaveLength(1)
  expect(harness.session.state.phase).toBe(Phase.Closed)
})

test('a user close during a close the session did not choose stays closed after a superseded loss', async () => {
  const harness = fixture()
  await harness.session.open()
  const presence = harness.presences[0]!
  const flushing = Promise.withResolvers<void>()
  const flushed = Promise.withResolvers<void>()
  harness.fs.flush = async () => {
    flushing.resolve()
    await flushed.promise
  }
  harness.boots[0]!.resolveOutcome({ kind: BootOutcomeKind.STOPPED })
  await flushing.promise

  supersede(harness)
  const closing = harness.session.close()
  flushed.resolve()
  await closing
  await Bun.sleep(0)
  expect(harness.session.state).toMatchObject({
    phase: Phase.Closed,
    haltReason: HaltReason.Stopped,
    message: SUPERSEDED_LOSS.message,
  })
  expect(presence.left).toBe(true)
  expect(harness.options).toHaveLength(1)
})

test('a superseded loss joins presence again once, however often presence then fails', async () => {
  const harness = fixture()
  await supersededWithEndedPresence(harness)
  await Bun.sleep(0)
  expect(harness.presences).toHaveLength(2)

  harness.presences[1]!.end(new Error(PRESENCE_FAILURE))
  await Bun.sleep(0)
  expect(harness.presences).toHaveLength(2)
})

test('presence failing while a superseded session joins again shows a failure to retry', async () => {
  const harness = fixture()
  await supersededWithEndedPresence(harness)
  await Bun.sleep(0)

  harness.presences[1]!.end(new Error(PRESENCE_FAILURE))
  expect(harness.session.state).toMatchObject({
    phase: Phase.Failed,
    message: PRESENCE_FAILURE,
    remedy: Remedy.Retry,
  })
  harness.presenceControl.autoStart = true
  await harness.session.open()
  expect(harness.session.state.phase).toBe(Phase.Ready)
  await harness.session.close()
})
