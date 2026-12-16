import { test, expect } from 'bun:test'
import { PresenceRole, PresenceWait } from '@waffle-os/runtime/workspaces'
import { LEADER_CLOSED_MESSAGE } from '../../src/session/presence'
import { Phase, Wait, type State } from '../../src/session/state'
import { WORKSPACE } from '../../src/session/storage'
import { fixture } from './fixture'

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
  const opened = harness.session.open()
  await starting.promise
  harness.presences[0]!.follow(PresenceWait.Leader)
  await opened
  expect(harness.session.state.phase).toBe(Phase.Following)
  // The aborted boot disposes its runtime on its own turn.
  for (let turn = 0; turn < 100 && !harness.events.includes('dispose'); turn++) await Bun.sleep(1)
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
