import { test, expect } from 'bun:test'
import { VfsError } from '@waffle-os/runtime'
import { Phase, type State } from '../../src/session/state'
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
  const ready = harness.fs.ready.bind(harness.fs)
  harness.fs.ready = async () => {
    harness.fs.ready = ready
    throw new VfsError(StorageCode.HandoffTimeout, 'waffle-vfs-opfs', 'still held after handoff')
  }
  const { seen, closed } = closeOnBooting(harness, 2)

  await harness.session.open()
  await closed

  expectClosedWithoutBooting(harness, seen)
})
