import { expect, test } from 'bun:test'
import { BootOutcomeKind, OwnerLossReason, VfsError, VfsErrorCode } from '@waffle-os/runtime'
import { LifecycleEvent } from '../../src/session/host-control'
import { FailedLoad, SystemLoad } from '../../src/session/load'
import type { Session } from '../../src/session/session'
import { HaltReason, Phase, Remedy } from '../../src/session/state'
import { fixture, joining, RELOAD } from './fixture'

function missing(late?: Promise<boolean>) {
  const h = fixture()
  const signals: AbortSignal[] = []
  const original = new TypeError('Network import failed')
  const check = Promise.withResolvers<boolean>()
  const disposed = Promise.withResolvers<void>()
  const dispose = h.runtime.dispose
  h.runtime.dispose = async () => {
    await dispose()
    disposed.resolve()
    throw original
  }
  h.session.observeLoad = async (owner, run, signal) => {
    if (owner !== SystemLoad.Network) return run()
    signals.push(signal)
    signal.addEventListener('abort', () => check.resolve(false), { once: true })
    throw new FailedLoad(original, check.promise, late)
  }
  return { ...h, signals, check, disposed: disposed.promise }
}

test('cleanup starts before a late link and a repeated rejection is reported once', async () => {
  const h = missing()
  const opening = h.session.open()
  await h.disposed
  expect(h.session.state.phase).toBe(Phase.Booting)
  h.check.resolve(true)
  await opening
  const failure = h.session.state
  expect(failure).toMatchObject({
    phase: Phase.Failed,
    remedy: Remedy.Reload,
    message: 'Network import failed.',
  })
  const presence = h.presences[0]!
  const release = presence.holdLeave()
  h.platform.site.reload = async () => {
    h.events.push(RELOAD)
    throw new Error('Navigation refused')
  }
  const reload = h.session.reloadUpdate(failure)
  await presence.leaveCalled
  expect(h.events).not.toContain(RELOAD)
  release()
  await reload
  expect(h.session.state).toMatchObject({
    phase: Phase.Failed,
    remedy: Remedy.Reload,
    detail: 'Navigation refused',
  })
  await h.session.reloadUpdate(failure)
  expect(h.events.filter((e) => e === RELOAD)).toHaveLength(1)
  expect(h.options).toHaveLength(1)
  await h.session.close()
})

test('a different cleanup failure remains in the diagnostic', async () => {
  const h = missing()
  h.runtime.dispose = async () => {
    throw new Error('Another failure')
  }
  h.check.resolve(true)
  await h.session.open()
  expect(h.session.state).toMatchObject({
    remedy: Remedy.Reload,
    message: 'Network import failed. Could not close the workspace. Another failure.',
  })
  await h.session.close()
})

test('a close during a stalled verification aborts the check and owns settlement', async () => {
  const h = missing()
  const opening = h.session.open()
  await h.disposed
  await h.session.close()
  await opening
  h.check.resolve(true)
  expect(h.session.state.phase).toBe(Phase.Closed)
  expect(h.events).not.toContain(RELOAD)
})

test('a confirmed loss during disposal takes priority over a verified miss', async () => {
  const h = missing()
  const opening = h.session.open()
  await h.disposed
  h.fs.onOwnershipLost!({ reason: OwnerLossReason.StorageLost, message: 'Workspace cleared' })
  h.check.resolve(true)
  await opening
  expect(h.session.state).toMatchObject({ phase: Phase.Failed, remedy: Remedy.StartFresh })
  expect(h.events).not.toContain(RELOAD)
  await h.session.close()
})

test('a follower can fail after the original open promise has settled', async () => {
  const h = missing()
  const { presence, opened } = await joining(h)
  presence.follow()
  await opened
  expect(h.session.state.phase).toBe(Phase.Following)
  const failed = Promise.withResolvers<void>()
  h.session.onChange = (state) => {
    if (state.phase === Phase.Failed) failed.resolve()
  }
  presence.start()
  await h.disposed
  h.check.resolve(true)
  await failed.promise
  expect(h.session.state.remedy).toBe(Remedy.Reload)
  expect(h.events).not.toContain(RELOAD)
  await h.session.close()
})

test('another leader superseding a stalled probe cannot inherit the failed boot', async () => {
  const h = missing()
  const { presence, opened } = await joining(h)
  presence.start()
  await h.disposed
  presence.follow()
  h.check.resolve(true)
  await opened
  expect(h.session.state.phase).toBe(Phase.Following)
  expect(h.session.state.remedy).toBeUndefined()
  await h.session.close()
  expect(h.events).not.toContain(RELOAD)
})

/** The boot has failed and says so, while the check of its file goes on. */
async function failedWhileChecking() {
  const late = Promise.withResolvers<boolean>()
  const h = missing(late.promise)
  h.check.resolve(false)
  await h.session.open()
  expect(h.session.state.phase).toBe(Phase.Failed)
  expect(h.session.state.remedy).not.toBe(Remedy.Reload)
  const prove = async () => {
    late.resolve(true)
    await Bun.sleep(0)
  }
  return { ...h, prove }
}

test('a late proof adds the reload to a failure already shown', async () => {
  const h = await failedWhileChecking()
  const { message } = h.session.state
  await h.prove()
  expect(h.session.state).toMatchObject({ phase: Phase.Failed, remedy: Remedy.Reload, message })
  await h.session.close()
})

test('the next boot and a close cancel the check, and its answer changes nothing', async () => {
  const retried = await failedWhileChecking()
  expect(retried.signals[0]?.aborted).toBe(false)
  retried.session.observeLoad = undefined
  await retried.session.open()
  expect(retried.signals[0]?.aborted).toBe(true)
  const next = retried.session.state
  await retried.prove()
  expect(retried.session.state).toBe(next)
  await retried.session.close()

  const closed = await failedWhileChecking()
  await closed.session.close()
  expect(closed.signals[0]?.aborted).toBe(true)
  await closed.prove()
  expect(closed.session.state.phase).toBe(Phase.Closed)
})

const NO_WORKER = 'The module worker could not start'

/** Collects the errors that had the Workers checked. Each check answers `verified`. */
function watchChecks(session: Session, verified: boolean, late?: Promise<boolean>) {
  const checked: unknown[] = []
  session.checkWorkers = (error) => {
    checked.push(error)
    return new FailedLoad(error, Promise.resolve(verified), late)
  }
  return checked
}

/** A start whose support Worker does not run, and the page's answer to its missing files. */
function workerless(verified: boolean, late?: Promise<boolean>) {
  const h = fixture()
  h.platform.probeRuntimeSupport = async () => ({
    worker: false,
    sharedArrayBuffer: false,
    webgpu: false,
  })
  return { ...h, checked: watchChecks(h.session, verified, late) }
}

test('a start without its Worker offers a reload once the check proves the update', async () => {
  const h = workerless(true)
  await h.session.open()
  expect(h.checked).toHaveLength(1)
  expect(h.session.state).toMatchObject({
    phase: Phase.Failed,
    remedy: Remedy.Reload,
    message: NO_WORKER + '.',
  })
  await h.session.close()
})

test('a start without its Worker keeps Retry while no update is proven', async () => {
  const late = Promise.withResolvers<boolean>()
  const h = workerless(false, late.promise)
  await h.session.open()
  expect(h.session.state).toMatchObject({ phase: Phase.Failed, message: NO_WORKER + '.' })
  expect(h.session.state.remedy).toBeUndefined()
  const shown = Promise.withResolvers<void>()
  h.session.onChange = () => shown.resolve()
  late.resolve(true)
  await shown.promise
  expect(h.session.state).toMatchObject({ remedy: Remedy.Reload, message: NO_WORKER + '.' })
  await h.session.close()
})

test('a disk that lost its Worker offers a reload once the check proves the update', async () => {
  const h = workerless(true)
  h.platform.probeRuntimeSupport = async () => {
    throw new VfsError(VfsErrorCode.IoError, 'waffle-vfs-opfs', 'OPFS worker lost before open')
  }
  await h.session.open()
  expect(h.checked).toHaveLength(1)
  expect(h.session.state).toMatchObject({ phase: Phase.Failed, remedy: Remedy.Reload })
  await h.session.close()
})

const PANIC = {
  kind: BootOutcomeKind.INIT_EXITED,
  exit: { kind: 'exited', code: 1, status: 1 << 8 },
} as const

async function startShell({ session, hostHub, boots }: ReturnType<typeof fixture>) {
  const started = Promise.withResolvers<void>()
  session.onShellStarted = started.resolve
  const peer = hostHub!.connect({ pid: 1, generation: boots[0]!.system.initImageGeneration })
  peer.send('{"role":"init-lifecycle"}\n')
  await peer.readLine()
  const { slavePath: tty, generation } = boots[0]!.consoleHandle
  const event = { event: LifecycleEvent.TtyStarted, tty, generation, pid: 7 }
  peer.send(JSON.stringify(event) + '\n')
  await started.promise
}

/** Init dies in a running session, and the check of its Workers answers when `late` does. */
async function panicked(shellStarted: boolean) {
  const h = fixture()
  const late = Promise.withResolvers<boolean>()
  const checked = watchChecks(h.session, false, late.promise)
  await h.session.open()
  if (shellStarted) await startShell(h)
  const closed = Promise.withResolvers<void>()
  h.session.onChange = (state) => {
    if (state.phase === Phase.Closed && !state.closing) closed.resolve()
  }
  h.boots[0]!.resolveOutcome(PANIC)
  await closed.promise
  expect(h.session.state).toMatchObject({ haltReason: HaltReason.InitExited })
  return { ...h, checked, late }
}

test('a panic before the first shell becomes a reload once the check proves the update', async () => {
  const { session, checked, late } = await panicked(false)
  expect(checked).toHaveLength(1)
  const shown = Promise.withResolvers<void>()
  session.onChange = () => shown.resolve()
  late.resolve(true)
  await shown.promise
  expect(session.state).toMatchObject({
    phase: Phase.Failed,
    remedy: Remedy.Reload,
    message: 'Kernel panic: init exited (exit code 1)',
  })
  await session.close()
})

test('a late proof does not replace what follows the panic', async () => {
  const { session, late } = await panicked(false)
  await session.open()
  expect(session.state.phase).toBe(Phase.Ready)
  late.resolve(true)
  await late.promise
  await Promise.resolve()
  expect(session.state.phase).toBe(Phase.Ready)
  await session.close()
})

test('a panic after the first shell has no Workers checked', async () => {
  const { session, checked } = await panicked(true)
  expect(checked).toEqual([])
  await session.close()
})

test('an error with its own code has no Workers checked', async () => {
  const h = workerless(true)
  h.platform.probeRuntimeSupport = async () => {
    throw new VfsError(VfsErrorCode.CorruptDisk, 'waffle-vfs-opfs', 'extent files, no meta')
  }
  await h.session.open()
  expect(h.checked).toEqual([])
  expect(h.session.state).toMatchObject({ remedy: Remedy.EraseWorkspace })
  await h.session.close()
})

for (const [reason, checks, remedy] of [
  [OwnerLossReason.Fault, 1, Remedy.Reload],
  [OwnerLossReason.StorageLost, 0, Remedy.StartFresh],
] as const) {
  test(`storage lost to a ${reason} during the start leads to ${remedy}`, async () => {
    const h = fixture()
    const checked = watchChecks(h.session, true)
    const reached = Promise.withResolvers<void>()
    h.session.onChange = (state) => {
      if (state.phase === Phase.Failed && state.remedy === remedy) reached.resolve()
    }
    h.session.observeLoad = (owner, run) => {
      if (owner !== SystemLoad.Network) return run()
      h.fs.onOwnershipLost!({ reason, message: 'Kernel Worker lost' })
      return run()
    }
    await h.session.open()
    await reached.promise
    expect(checked).toHaveLength(checks)
    await h.session.close()
  })
}

test('storage lost under a running system has no Workers checked', async () => {
  const h = fixture()
  const checked = watchChecks(h.session, true)
  await h.session.open()
  expect(h.session.state.phase).toBe(Phase.Ready)
  const failed = Promise.withResolvers<void>()
  h.session.onChange = (state) => {
    if (state.phase === Phase.Failed) failed.resolve()
  }
  h.fs.onOwnershipLost!({ reason: OwnerLossReason.Fault, message: 'Kernel Worker lost' })
  await failed.promise
  expect(checked).toEqual([])
  expect(h.session.state).toMatchObject({ remedy: Remedy.Retry })
  await h.session.close()
})
