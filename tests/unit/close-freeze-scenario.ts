import { expect, test } from 'bun:test'
import { OwnerLossReason } from '@waffle-os/runtime'
import { Phase } from '../../src/session/state'
import { fixture } from './fixture'

// Run by `session-close-failure.test.ts` in a process it can kill: a regression here spins in
// microtasks, which no timeout inside the process can end.

const SUPERSEDED_LOSS = { reason: OwnerLossReason.Superseded, message: 'Another owner wrote it' }

/** Another tab wrote the workspace: the close that follows fails in the app's stopping hook. */
async function supersedeWithFailingHook() {
  const harness = fixture()
  await harness.session.open()
  const stopping = Promise.withResolvers<void>()
  harness.session.onStopping = async () => {
    stopping.resolve()
    throw new Error('The app would not stop')
  }
  harness.fs.ownershipLost = true
  harness.fs.onOwnershipLost!(SUPERSEDED_LOSS)
  await stopping.promise
  return harness
}

test('a superseded page boots again after its close failed', async () => {
  const harness = await supersedeWithFailingHook()
  harness.session.onStopping = undefined
  const ready = Promise.withResolvers<void>()
  harness.session.onChange = ({ phase }) => {
    if (phase === Phase.Ready) ready.resolve()
  }
  harness.presences[0]!.rejoin()
  await ready.promise
  expect(harness.options).toHaveLength(2)
  expect(harness.events.filter((event) => event === 'dispose')).toHaveLength(1)
})

test('a close by the user ends a start that waits for a failing close', async () => {
  const harness = await supersedeWithFailingHook()
  harness.presences[0]!.rejoin()
  await harness.session.close()
  await Bun.sleep(0)
  expect(harness.session.state.phase).toBe(Phase.Closed)
  expect(harness.session.state.closing).toBeUndefined()
  expect(harness.options).toHaveLength(1)
  expect(harness.presences.every((presence) => presence.left)).toBe(true)
})
