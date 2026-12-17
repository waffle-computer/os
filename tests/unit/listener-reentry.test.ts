import { test, expect } from 'bun:test'
import { VfsError } from '@waffle-os/runtime'
import { Phase, type State } from '../../src/session/state'
import { StorageCode } from '../../src/session/storage'
import { fixture } from './fixture'

type Harness = ReturnType<typeof fixture>

const JOIN_FAILURE = 'presence is unavailable'
const ERASE_FAILURE = 'the damaged workspace is still locked'

/**
 * Run `operation` from the session's own change handler, once, on the first state `when` accepts.
 * Settles with the operation the handler began.
 */
function onFirst(
  harness: Harness,
  when: (state: State) => boolean,
  operation: (harness: Harness) => Promise<void>,
) {
  const began = Promise.withResolvers<void>()
  let entered = false
  harness.session.onChange = (state) => {
    if (entered || state.closing || !when(state)) return
    entered = true
    began.resolve(operation(harness))
  }
  return began.promise
}

function eraseEvents(harness: Harness) {
  return harness.events.filter((event) => event.startsWith('erase'))
}

test('an open that a failed start prompts starts again', async () => {
  const harness = fixture()
  const join = harness.platform.joinWorkspace
  let joins = 0
  harness.platform.joinWorkspace = (workspace, options) => {
    joins++
    if (joins === 1) throw new Error(JOIN_FAILURE)
    return join(workspace, options)
  }
  const reopened = onFirst(
    harness,
    (state) => state.phase === Phase.Failed,
    (h) => h.session.open(),
  )

  await harness.session.open()
  await reopened
  expect(joins).toBe(2)
  expect(harness.session.state.phase).toBe(Phase.Ready)
  await harness.session.close()
})

test('an erase that a failed erase prompts erases again', async () => {
  const harness = fixture()
  const ready = harness.fs.ready.bind(harness.fs)
  harness.fs.ready = async () => {
    harness.fs.ready = ready
    throw new VfsError(StorageCode.CorruptDisk, 'waffle-vfs-opfs', 'extent files, no meta')
  }
  await harness.session.open()
  expect(harness.session.state.code).toBe(StorageCode.CorruptDisk)
  const erase = harness.platform.eraseCorrupt
  harness.platform.eraseCorrupt = async (name) => {
    harness.platform.eraseCorrupt = erase
    harness.events.push(`erase ${name}`)
    throw new VfsError(StorageCode.CorruptDisk, 'waffle-vfs-opfs', ERASE_FAILURE)
  }
  const erasedAgain = onFirst(
    harness,
    (state) => state.phase === Phase.Failed,
    (h) => h.session.eraseWorkspace(),
  )

  await harness.session.eraseWorkspace()
  await erasedAgain
  expect(eraseEvents(harness)).toHaveLength(2)
  expect(harness.session.state.phase).toBe(Phase.Ready)
  await harness.session.close()
})

test('a reset that a failed reset prompts runs again', async () => {
  const harness = fixture()
  await harness.session.open()
  const { unlink } = harness.root
  harness.root.unlink = async () => {
    harness.root.unlink = unlink
    throw new Error('unlink failed')
  }
  const resetAgain = onFirst(
    harness,
    (state) => state.phase === Phase.Failed && state.resetFailed === true,
    (h) => h.session.resetHome(),
  )

  await harness.session.resetHome()
  await resetAgain
  expect(harness.events.filter((event) => event === 'unlink home/user true')).toHaveLength(1)
  expect(harness.session.state).toMatchObject({ phase: Phase.Ready, message: 'Home reset.' })
  expect(harness.boots).toHaveLength(2)
  await harness.session.close()
})

test('a reset that the Ready state ending a reset prompts runs again', async () => {
  const harness = fixture()
  await harness.session.open()
  const resetAgain = onFirst(
    harness,
    (state) => state.phase === Phase.Ready,
    (h) => h.session.resetHome(),
  )

  await harness.session.resetHome()
  await resetAgain
  expect(harness.events.filter((event) => event === 'unlink home/user true')).toHaveLength(2)
  expect(harness.session.state.phase).toBe(Phase.Ready)
  expect(harness.boots).toHaveLength(3)
  await harness.session.close()
})

test('an open that the Ready state ending a reset prompts joins nothing beside it', async () => {
  const harness = fixture()
  await harness.session.open()
  const reopened = onFirst(
    harness,
    (state) => state.phase === Phase.Ready,
    (h) => h.session.open(),
  )

  await harness.session.resetHome()
  await reopened
  expect(harness.session.state.phase).toBe(Phase.Ready)
  expect(harness.presences).toHaveLength(2)
  expect(harness.boots).toHaveLength(2)
  await harness.session.close()
})
