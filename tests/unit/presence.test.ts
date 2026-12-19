import { test, expect } from 'bun:test'
import { OwnerLossReason, VfsError, VfsErrorCode } from '@waffle-os/runtime'
import { PresenceRole, PresenceWait } from '@waffle-os/runtime/workspaces'
import type { bootImage } from '../../src/session/boot'
import { LEADER_CLOSED_MESSAGE } from '../../src/session/presence'
import { HaltReason, Phase, Remedy, Wait, type State } from '../../src/session/state'
import { WORKSPACE } from '../../src/session/storage'
import { fixture, RELOAD, type FakePresence } from './fixture'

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
    VfsErrorCode.StorageHandoffTimeout,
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

test('a page waiting for a tab from before a clear says so until it starts', async () => {
  const harness = fixture()
  const { opened, presence } = await following(harness)
  presence.set({ role: PresenceRole.Joining, wait: PresenceWait.OldPage })
  expect(harness.session.state).toMatchObject({ phase: Phase.Booting, wait: Wait.OldPage })
  expect(harness.session.state.message).toContain('Close that tab')
  presence.start()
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

test('presence that fails under a running session closes it and says why', async () => {
  const harness = fixture()
  await harness.session.open()
  const closed = reached(harness, ({ phase, closing }) => phase === Phase.Closed && !closing)
  harness.presences[0]!.end(new Error('Web Locks failed'))
  await closed
  expect(harness.session.state.message).toBe('Web Locks failed.')
})

test('presence that fails while following is shown as a failure', async () => {
  const harness = fixture()
  const { opened, presence } = await following(harness)
  presence.follow()
  await opened
  presence.end(new Error('Web Locks failed'))
  expect(harness.session.state).toMatchObject({ phase: Phase.Failed, message: 'Web Locks failed.' })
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
    throw new VfsError(VfsErrorCode.StorageUnavailable, OPFS_VFS, 'Web Locks are unavailable')
  }
  await harness.session.open()
  expect(harness.session.state).toMatchObject({
    phase: Phase.Failed,
    code: VfsErrorCode.StorageUnavailable,
  })
  expect(harness.session.state.message).toContain('Web Locks are unavailable')
})

test('closing while a handoff retry waits for presence to leave keeps the session closed', async () => {
  const harness = fixture()
  failReadyOnce(harness, handoffTimeout())
  const opened = harness.session.open()
  // The start joins presence once this turn yields.
  await Promise.resolve()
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

test('a start abandoned while storage opens never shows its error as progress', async () => {
  const harness = fixture()
  harness.presenceControl.abandonStarts = 1
  const abandoned = new Error('Filesystem startup was abandoned')
  const ready = harness.fs.ready.bind(harness.fs)
  // As the runtime: it reports the failed state, then its readiness rejects.
  harness.fs.ready = async () => {
    harness.fs.ready = ready
    harness.options.at(-1)!.filesystem!.onStateChange!({ status: 'failed', error: abandoned })
    throw abandoned
  }
  const seen: State[] = []
  harness.session.onChange = (state) => seen.push(state)

  await harness.session.open()
  expect(harness.presences[0]!.starts).toBe(2)
  expect(seen.map((state) => state.phase)).not.toContain(Phase.Failed)
  expect(seen.filter((state) => state.message !== undefined)).toEqual([])
  expect(harness.session.state.phase).toBe(Phase.Ready)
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
  failReadyOnce(harness, new VfsError(VfsErrorCode.CorruptDisk, OPFS_VFS, 'extent files, no meta'))
  await harness.session.open()
  expect(harness.session.state.code).toBe(VfsErrorCode.CorruptDisk)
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

const SUPERSEDED = 'Waffle OS ran in another tab; restarted from its saved disk.'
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
    message: `${PRESENCE_FAILURE}.`,
    remedy: Remedy.Retry,
  })
  harness.presenceControl.autoStart = true
  await harness.session.open()
  expect(harness.session.state.phase).toBe(Phase.Ready)
  await harness.session.close()
})

/** Supersede the running session while its presence stays joined, as the runtime's does. */
async function supersededWithLivePresence(harness: Harness) {
  await harness.session.open()
  const closed = reached(harness, isSuperseded)
  supersede(harness)
  await closed
  return harness.presences[0]!
}

function expectEveryPresenceLeft(harness: Harness) {
  expect(harness.presences.filter((presence) => !presence.left)).toEqual([])
}

test('a close while a closed session leaves its presence is the one in flight', async () => {
  const harness = fixture()
  const presence = await supersededWithLivePresence(harness)
  const release = presence.holdLeave()

  const closing = harness.session.close()
  const again = harness.session.close()
  const opening = harness.session.open()
  expect(await settledByNextTask(again)).toBe(Order.Pending)
  expect(await settledByNextTask(opening)).toBe(Order.Pending)
  release()
  await Promise.all([closing, again, opening])
  expect(presence.left).toBe(true)
  // An open during a close settles with it, without opening.
  expect(harness.presences).toHaveLength(1)
  expect(harness.session.state.phase).toBe(Phase.Closed)
})

/** What the runtime's presence ends with in a page from before the site's data was cleared. */
const outdated = () =>
  Object.assign(new Error('Reload the page to open the workspace again.'), {
    code: VfsErrorCode.OwnerLost,
  })

test('a follower that is told of a clear says to reload, and Retry loads the page again', async () => {
  const harness = fixture()
  const { opened, presence } = await following(harness)
  presence.follow()
  await opened
  presence.end(outdated())
  expect(harness.session.state).toMatchObject({
    phase: Phase.Failed,
    message: 'Reload the page to open the workspace again.',
    remedy: Remedy.Retry,
  })
  await harness.session.open()
  expect(harness.events).toEqual([RELOAD])
  expect(harness.presences).toHaveLength(1)
})

test('a presence that ended while it was joined fails the start instead of leaving it booting', async () => {
  const harness = fixture()
  const { joinWorkspace } = harness.platform
  harness.presenceControl.autoStart = false
  harness.platform.joinWorkspace = (workspace, options) => {
    const presence = joinWorkspace(workspace, options) as FakePresence
    presence.state = { role: PresenceRole.Ended, error: outdated() }
    return presence
  }
  await harness.session.open()
  expect(harness.session.state).toMatchObject({ phase: Phase.Failed, remedy: Remedy.Retry })
  await harness.session.open()
  expect(harness.events).toEqual([RELOAD])
})

test('a superseded session that follows another tab fails when presence then fails', async () => {
  const harness = fixture()
  const presence = await supersededWithLivePresence(harness)

  presence.follow()
  expect(harness.session.state.phase).toBe(Phase.Following)
  presence.end(new Error(PRESENCE_FAILURE))
  expect(harness.session.state).toMatchObject({
    phase: Phase.Failed,
    message: `${PRESENCE_FAILURE}.`,
    remedy: Remedy.Retry,
  })
  expect(harness.presences).toHaveLength(1)
})

/** Count the calls `harness` makes to `name` on its platform after `closedAt()` turned true. */
function callsAfterClose<K extends 'joinWorkspace' | 'eraseCorrupt'>(
  harness: Harness,
  name: K,
  closed: () => boolean,
) {
  const calls = { count: 0 }
  const call = harness.platform[name] as (...args: unknown[]) => unknown
  const counted = (...args: unknown[]) => {
    if (closed()) calls.count++
    return call(...args)
  }
  Object.assign(harness.platform, { [name]: counted })
  return calls
}

for (const [name, method, prepare, begin] of [
  [
    'open that cannot join',
    'joinWorkspace',
    (harness: Harness) => {
      harness.platform.joinWorkspace = () => {
        throw new VfsError(VfsErrorCode.StorageUnavailable, OPFS_VFS, 'Web Locks are unavailable')
      }
      return Promise.resolve()
    },
    (harness: Harness) => harness.session.open(),
  ],
  [
    'erase',
    'eraseCorrupt',
    async (harness: Harness) => {
      failReadyOnce(harness, new VfsError(VfsErrorCode.CorruptDisk, OPFS_VFS, 'no meta'))
      await harness.session.open()
      harness.platform.eraseCorrupt = async () => {
        throw new VfsError(VfsErrorCode.CorruptDisk, OPFS_VFS, 'still corrupt')
      }
      // A failed erase leaves no membership behind: the next erase starts without leaving one.
      await harness.session.eraseWorkspace()
      await Bun.sleep(0)
      expect(harness.session.state.code).toBe(VfsErrorCode.CorruptDisk)
    },
    (harness: Harness) => harness.session.eraseWorkspace(),
  ],
] as const) {
  test(`a close that Booting prompts during an ${name} stops it`, async () => {
    const harness = fixture()
    await prepare(harness)
    let closing: Promise<void> | undefined
    const late = callsAfterClose(harness, method, () => closing !== undefined)
    harness.session.onChange = (state) => {
      if (state.phase === Phase.Booting && !closing) closing = harness.session.close()
    }

    await begin(harness)
    await closing
    await Bun.sleep(0)
    expect(closing).toBeDefined()
    expect(late.count).toBe(0)
    expect(harness.session.state.phase).toBe(Phase.Closed)
  })
}

test('an open that Booting prompts joins nothing beside the start under way', async () => {
  const harness = fixture()
  let reopened: Promise<void> | undefined
  harness.session.onChange = (state) => {
    if (state.phase === Phase.Booting && !reopened) reopened = harness.session.open()
  }

  await harness.session.open()
  await reopened
  await harness.session.close()
  expect(harness.presences).toHaveLength(1)
  expectEveryPresenceLeft(harness)
})

test('an open that the superseded state prompts joins presence once', async () => {
  const harness = fixture()
  await harness.session.open()
  const presence = harness.presences[0]!
  endPresenceOnDispose(harness, presence)
  const release = presence.holdLeave()
  let reopened: Promise<void> | undefined
  const closed = Promise.withResolvers<void>()
  harness.session.onChange = (state) => {
    if (!isSuperseded(state) || state.closing || reopened) return
    reopened = harness.session.open()
    closed.resolve()
  }

  supersede(harness)
  await closed.promise
  // Joining again waits for the ended presence to finish leaving.
  await Bun.sleep(0)
  expect(harness.presences).toHaveLength(1)
  release()
  await reopened
  await harness.session.close()
  expect(harness.presences).toHaveLength(2)
  expectEveryPresenceLeft(harness)
})

test('a loss the pre-reset runtime reports late does not reach a later close', async () => {
  const harness = fixture()
  await harness.session.open()
  const staleLoss = harness.fs.onOwnershipLost!
  harness.presenceControl.autoStart = false

  void harness.session.resetHome()
  for (let turn = 0; turn < 50 && harness.presences.length < 2; turn++) await Bun.sleep(0)
  expect(harness.presences).toHaveLength(2)
  staleLoss({ reason: OwnerLossReason.StorageLost, message: 'stale loss' })

  await harness.session.close()
  expect(harness.session.state.phase).toBe(Phase.Closed)
  expect(harness.session.state.message).toBeUndefined()
})

test(
  'a superseded loss a reset meets while presence already ended boots again from disk',
  async () => {
    const harness = fixture()
    await harness.session.open()
    const presence = harness.presences[0]!
    const dispose = harness.runtime.dispose
    // As the runtime: the reset's disposal ends presence and reports that another tab wrote the disk.
    harness.runtime.dispose = async () => {
      harness.runtime.dispose = dispose
      presence.end()
      supersede(harness)
      return dispose()
    }
    const recovered = reached(harness, (state) => state.phase === Phase.Ready)

    void harness.session.resetHome()
    expect(await settles(recovered)).toBe(Order.Settled)
    expect(harness.session.state).toMatchObject({ phase: Phase.Ready, message: SUPERSEDED })
    expect(harness.presences).toHaveLength(2)
    expect(presence.left).toBe(true)
    await harness.session.close()
  },
  TEST_TIMEOUT_MS,
)
