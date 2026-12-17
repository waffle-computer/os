import { test, expect } from 'bun:test'
import {
  Errno,
  RuntimeStartupStage,
  VfsErrnoError,
  VfsError,
  VfsErrorCode,
} from '@waffle-os/runtime'
import { Phase, Remedy, Wait, type State } from '../../src/session/state'
import { WORKSPACE } from '../../src/session/storage'
import { fixture, busy } from './fixture'

const OPFS_VFS = 'waffle-vfs-opfs'
const CONTENDED = {
  name: 'NoModificationAllowedError',
  message:
    'Access Handles cannot be created if there is another open Access Handle or Writable stream associated with the same file.',
  file: 'waffle-disks/waffle-os/meta',
}
const handoffTimeout = () =>
  new VfsError(
    VfsErrorCode.StorageHandoffTimeout,
    OPFS_VFS,
    `OPFS file ${CONTENDED.file} is still held by another handle after the handoff window (${CONTENDED.name}: ${CONTENDED.message})`,
    { detail: CONTENDED },
  )
const CORRUPT_TEXT = 'Workspace waffle-os has extent files but no meta file'
const corrupt = () => new VfsError(VfsErrorCode.CorruptDisk, OPFS_VFS, CORRUPT_TEXT)

function failingReady(harness: ReturnType<typeof fixture>, failures: readonly (() => Error)[]) {
  const ready = harness.fs.ready.bind(harness.fs)
  let attempt = 0
  harness.fs.ready = async () => {
    const failure = failures[attempt++]
    if (failure) throw failure()
    return ready()
  }
}

async function openThrough(failures: readonly (() => Error)[]) {
  const harness = fixture()
  failingReady(harness, failures)
  const seen: Phase[] = []
  harness.session.onChange = (state) => seen.push(state.phase)
  await harness.session.open()
  expect(seen).not.toContain(Phase.Busy)
  return harness
}

test('a storage handoff timeout retries once, then reports the browser text without takeover', async () => {
  const { session, options } = await openThrough([handoffTimeout, handoffTimeout])
  expect(options).toHaveLength(2)
  expect(session.state).toMatchObject({
    phase: Phase.Failed,
    code: VfsErrorCode.StorageHandoffTimeout,
    detail: `${CONTENDED.name}: ${CONTENDED.message}`,
    remedy: Remedy.Retry,
  })
  expect(session.state.message).toContain(CONTENDED.message)
  expect(session.state.message).toContain('restart the browser')
  expect(session.state.message).not.toContain('held by another tab')
})

test('a storage handoff timeout that clears on the automatic retry boots', async () => {
  const { session, options } = await openThrough([handoffTimeout])
  expect(options).toHaveLength(2)
  expect(session.state.phase).toBe(Phase.Ready)
  await session.close()
})

test('an EIO at startup fails at once with the browser text', async () => {
  const text = `OPFS file ${CONTENDED.file} could not be opened (InvalidStateError: An attempt was made to use an object that is not, or is no longer, usable)`
  const { session, options } = await openThrough([() => new VfsErrnoError(Errno.EIO, text)])
  expect(options).toHaveLength(1)
  expect(session.state).toMatchObject({
    phase: Phase.Failed,
    code: VfsErrorCode.IoError,
    detail: text,
    remedy: Remedy.Retry,
  })
  expect(session.state.message).toContain(text)
})

test('denied OPFS keeps its text and says how to enable storage', async () => {
  const { session, options } = await openThrough([
    () =>
      new VfsError(
        VfsErrorCode.StorageUnavailable,
        OPFS_VFS,
        'OPFS storage is unavailable: OPFS blocked',
      ),
  ])
  expect(options).toHaveLength(1)
  expect(session.state).toMatchObject({
    phase: Phase.Failed,
    code: VfsErrorCode.StorageUnavailable,
  })
  expect(session.state.message).toContain('OPFS blocked')
  expect(session.state.message).toContain('OPFS storage enabled')
  expect(session.state.remedy).toBeUndefined()
})

const BROKEN_STORAGE = {
  name: 'InvalidStateError',
  message:
    'An operation that depends on state cached in an interface object was made but the state had changed since it was read from disk.',
  file: 'waffle-disks/waffle-os',
}
const restartRequired = () =>
  new VfsError(
    VfsErrorCode.StorageRestartRequired,
    OPFS_VFS,
    `OPFS directory ${BROKEN_STORAGE.file} could not be resolved (${BROKEN_STORAGE.name}: ${BROKEN_STORAGE.message})`,
    { detail: BROKEN_STORAGE },
  )

test('storage the browser broke fails at once, asks for a browser restart and offers no remedy', async () => {
  const { session, options } = await openThrough([restartRequired])
  expect(options).toHaveLength(1)
  expect(session.state).toMatchObject({
    phase: Phase.Failed,
    code: VfsErrorCode.StorageRestartRequired,
    detail: `${BROKEN_STORAGE.name}: ${BROKEN_STORAGE.message}`,
  })
  expect(session.state.remedy).toBeUndefined()
  const { message } = session.state
  expect(message).toStartWith("The browser's storage for this site stopped working.")
  expect(message).toContain(BROKEN_STORAGE.message)
  expect(message).toEndWith('Close every tab of this site and restart the browser.')
  expect(message).not.toContain('held by another tab')
})

test('storage the browser broke is never erased, and opening again meets it again', async () => {
  const { session, options } = await openThrough([restartRequired, restartRequired])
  await session.eraseWorkspace()
  expect(options).toHaveLength(1)
  await session.open()
  expect(options).toHaveLength(2)
  expect(session.state).toMatchObject({
    phase: Phase.Failed,
    code: VfsErrorCode.StorageRestartRequired,
  })
  expect(session.state.remedy).toBeUndefined()
})

test('only a refused workspace lock offers takeover', async () => {
  const { session, fs, options } = fixture()
  fs.ready = async () => {
    throw busy
  }
  await session.open()
  expect(options).toHaveLength(1)
  expect(session.state.phase).toBe(Phase.Busy)
  expect(session.state.code).toBeUndefined()
})

test('a teardown failure after a storage error keeps the storage error', async () => {
  const harness = fixture()
  harness.runtime.dispose = async () => {
    throw new Error('the storage worker did not stop')
  }
  failingReady(harness, [handoffTimeout])
  await harness.session.open()
  expect(harness.options).toHaveLength(1)
  expect(harness.session.state).toMatchObject({
    phase: Phase.Failed,
    code: VfsErrorCode.StorageHandoffTimeout,
    detail: `${CONTENDED.name}: ${CONTENDED.message}`,
    remedy: Remedy.Retry,
  })
  expect(harness.session.state.message).toContain(CONTENDED.message)
  expect(harness.session.state.message).toContain('the storage worker did not stop')
})

test('a teardown failure after a refused workspace lock is reported, not hidden behind takeover', async () => {
  const harness = fixture()
  harness.runtime.dispose = async () => {
    throw new Error('the storage worker did not stop')
  }
  harness.fs.ready = async () => {
    throw busy
  }
  await harness.session.open()
  expect(harness.session.state.phase).toBe(Phase.Failed)
  expect(harness.session.state.message).toContain('the storage worker did not stop')
})

async function bootThroughStages(stages: readonly [RuntimeStartupStage, unknown?][]) {
  const harness = fixture()
  const ready = harness.fs.ready.bind(harness.fs)
  const seen: State[] = []
  harness.fs.ready = async () => {
    const report = harness.options.at(-1)!.onStartupStage!
    for (const [stage, detail] of stages) {
      report(stage, detail)
      seen.push(harness.session.state)
    }
    return ready()
  }
  await harness.session.open()
  return { ...harness, seen }
}

test('a previous owner still closing storage shows as a handoff wait until storage is ready', async () => {
  const { session, seen } = await bootThroughStages([
    [RuntimeStartupStage.Opening],
    [RuntimeStartupStage.LockAcquired],
    [RuntimeStartupStage.StorageHandoff, CONTENDED],
    [RuntimeStartupStage.StorageReady],
  ])
  expect(seen.map(({ phase, wait }) => ({ phase, wait }))).toEqual([
    { phase: Phase.Booting, wait: undefined },
    { phase: Phase.Booting, wait: undefined },
    { phase: Phase.Booting, wait: Wait.StorageHandoff },
    { phase: Phase.Booting, wait: undefined },
  ])
  expect(seen[2]?.message).toContain(CONTENDED.file)
  expect(seen[3]?.message).toBeUndefined()
  expect(session.state.phase).toBe(Phase.Ready)
  expect(session.state.wait).toBeUndefined()
  await session.close()
})

test('waiting for the workspace lock shows the previous owner until the lock is granted', async () => {
  const { session, seen } = await bootThroughStages([
    [RuntimeStartupStage.LockWaiting],
    [RuntimeStartupStage.LockAcquired],
  ])
  expect(seen.map(({ wait }) => wait)).toEqual([Wait.PreviousOwner, undefined])
  expect(seen[0]?.message).toContain('previous Waffle OS session')
  expect(session.state.phase).toBe(Phase.Ready)
  await session.close()
})

test('a startup stage after boot leaves the ready state alone', async () => {
  const { session, options } = fixture()
  await session.open()
  const ready = session.state
  options.at(-1)!.onStartupStage!(RuntimeStartupStage.StorageHandoff, CONTENDED)
  expect(session.state).toBe(ready)
  await session.close()
})

test('a corrupt workspace offers erase, which erases after teardown and boots fresh', async () => {
  const { session, options, events, platform } = await openThrough([corrupt])
  expect(options).toHaveLength(1)
  expect(session.state).toMatchObject({
    phase: Phase.Failed,
    code: VfsErrorCode.CorruptDisk,
    remedy: Remedy.EraseWorkspace,
  })
  expect(session.state.message).toContain(CORRUPT_TEXT)

  const during: State[] = []
  const erase = platform.eraseCorrupt
  platform.eraseCorrupt = (name) => {
    during.push(session.state)
    return erase(name)
  }
  await session.eraseWorkspace()
  expect(during).toMatchObject([{ phase: Phase.Booting }])
  expect(events.filter((event) => event === 'dispose' || event.startsWith('erase'))).toEqual([
    'dispose',
    `erase ${WORKSPACE}`,
  ])
  expect(options).toHaveLength(2)
  expect(session.state.phase).toBe(Phase.Ready)
  expect(session.state.message).toContain('Erased')
  await session.close()
})

test('an erase that finds the workspace still held reports the hold and claims nothing', async () => {
  const { session, options, platform } = await openThrough([corrupt])
  platform.eraseCorrupt = async () => {
    throw handoffTimeout()
  }
  await session.eraseWorkspace()
  expect(options).toHaveLength(1)
  expect(session.state).toMatchObject({
    phase: Phase.Failed,
    code: VfsErrorCode.StorageHandoffTimeout,
    remedy: Remedy.Retry,
  })
  expect(session.state.message).toContain('not erased')
  expect(session.state.message).toContain('restart the browser')
  expect(session.state.message).not.toContain('Erased')
})

test('a refused erase reports why and does not boot', async () => {
  const { session, options, platform } = await openThrough([corrupt])
  const refusal = 'Workspace waffle-os is open in another owner'
  platform.eraseCorrupt = async () => {
    throw new VfsErrnoError(Errno.EBUSY, refusal)
  }
  await session.eraseWorkspace()
  expect(options).toHaveLength(1)
  expect(session.state.phase).toBe(Phase.Failed)
  expect(session.state.message).toContain(refusal)
  expect(session.state.message).toContain('not erased')
})

test('erase is offered only for a corrupt workspace', async () => {
  const { session, events } = await openThrough([
    () => new VfsErrnoError(Errno.EIO, 'read failed'),
    handoffTimeout,
    handoffTimeout,
  ])
  await session.eraseWorkspace()
  expect(session.state.code).toBe(VfsErrorCode.IoError)
  await session.open()
  expect(session.state).toMatchObject({
    code: VfsErrorCode.StorageHandoffTimeout,
    remedy: Remedy.Retry,
  })
  await session.eraseWorkspace()
  expect(session.state.code).toBe(VfsErrorCode.StorageHandoffTimeout)
  await session.open()
  await session.eraseWorkspace()
  expect(session.state.phase).toBe(Phase.Ready)
  expect(events.some((event) => event.startsWith('erase'))).toBe(false)
  await session.close()
})
