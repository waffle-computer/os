import { expect, test } from 'bun:test'
import {
  BootOutcomeKind,
  OwnerLossReason,
  PowerAction,
  RuntimeAvailabilityState,
  VfsError,
  VfsErrorCode,
} from '@waffle-os/runtime'
import { PresenceRole, PresenceWait } from '@waffle-os/runtime/workspaces'
import { LifecycleEvent } from '../../src/session/host-control'
import { FailedLoad, SystemLoad } from '../../src/session/load'
import { Phase, Remedy, Wait, type State } from '../../src/session/state'
import { fixture, joining, RELOAD } from './fixture'
import { retirement, type Retirement } from './fixtures/retirement'
import { ControlledOwner } from './fixtures/runtime-owner'
import { mirrorDisplay } from './fixtures/terminal-display'
import { View } from './fixtures/terminal-view'

const LOSS = 'Kernel Worker exit is unproven'
const DEADLINE = 'Runtime disposal did not finish before the deadline'
const STOP = 'The I/O Worker could not be stopped'
const SYNC = 'Final OPFS sync failed'
const START = 'The filesystem could not open'
const FLUSH = 'flush'
const WAITING = { role: PresenceRole.Starting, wait: PresenceWait.Retirement } as const

/** Deliver the resolved owner promises and queued Session announcements. */
const delivered = () => new Promise<void>((resolve) => setImmediate(resolve))

function diagnostics(state: State, ...messages: readonly string[]) {
  const text = [state.message, state.detail, state.saveError].join(' ')
  for (const message of messages) expect(text).toContain(message)
}

function noSaveClaim(h: Retirement) {
  expect(h.session.state.synced).not.toBe(true)
  expect(h.session.state.reloading).not.toBe(true)
  expect(h.seen.some((s) => s.synced)).toBe(false)
  expect(h.seen.some((s) => s.reloading)).toBe(false)
  expect(h.events).not.toContain(RELOAD)
}

function unavailable(h: Retirement, ...messages: readonly string[]) {
  const { state } = h.session
  expect(state).toMatchObject({ phase: Phase.Failed, remedy: Remedy.Unavailable })
  const failures = h.seen.filter((s) => s.phase === Phase.Failed)
  expect(failures.every((s) => s.remedy === Remedy.Unavailable)).toBe(true)
  expect(state.resetFailed).not.toBe(true)
  expect(state.closing).not.toBe(true)
  diagnostics(state, ...messages)
  noSaveClaim(h)
}

async function held(h: Retirement) {
  expect(h.grants).toHaveLength(1)
  expect(h.releases).toHaveLength(0)
  expect(await h.site.available()).toBe(false)
  expect(h.factory.calls).toBe(1)
}

async function released(h: Retirement) {
  await delivered()
  expect(h.releases).toHaveLength(1)
  expect(h.releases[0]).toBe(h.grants[0])
  expect(await h.site.available()).toBe(true)
}

async function retry(h: Retirement, previous: State, ...messages: readonly string[]) {
  await released(h)
  const { state } = h.session
  expect(state).not.toBe(previous)
  expect(state).toMatchObject({ phase: Phase.Failed, remedy: Remedy.Retry })
  diagnostics(state, ...messages)
  expect(h.factory.calls).toBe(1)
  expect(h.presences).toHaveLength(1)
  expect(h.seen.filter((s) => s.remedy === Remedy.Retry)).toHaveLength(1)
  noSaveClaim(h)
}

function bounded() {
  const h = retirement()
  h.first.stop = () => {
    throw new Error(DEADLINE)
  }
  return h
}

function failOpening(h: Retirement, error: Error) {
  const ready = h.fs.ready
  h.fs.ready = async () => {
    h.fs.ready = ready
    throw error
  }
}

async function lose(h: Retirement, reason: OwnerLossReason = OwnerLossReason.Fault) {
  await h.session.open()
  expect(h.session.state.phase).toBe(Phase.Ready)
  const bootId = h.session.state.bootId!
  h.fs.ownershipLost = true
  h.fs.onOwnershipLost!({ reason, message: LOSS })
  await h.first.stopping.promise
  await delivered()
  return bootId
}

test('a factory throw can leave a running lease behind without returning a Runtime', async () => {
  const h = retirement()
  h.factory.failure = new Error(START)
  await h.session.open()
  await held(h)
  unavailable(h, START)
  expect(h.first.stops).toBe(0)
  expect(h.boots).toBeEmpty()
  const previous = h.session.state
  h.first.release()
  await retry(h, previous, START)
  h.factory.failure = undefined
  await Promise.all([h.session.open(), h.session.open()])
  expect(h.session.state.phase).toBe(Phase.Ready)
  expect(h.factory.calls).toBe(2)
  expect(h.boots).toHaveLength(1)
  await h.session.close()
  expect(h.releases).toHaveLength(2)
  expect(h.releases[1]).toBe(h.grants[1])
})

test('a running fault and bounded stop keep both errors until a fresh Retry', async () => {
  const h = bounded()
  const bootId = await lose(h)
  unavailable(h, LOSS, DEADLINE)
  expect(h.events).not.toContain(FLUSH)
  expect(h.options[0]!.workspaceOwnership?.signal?.aborted).toBe(true)
  await held(h)
  const previous = h.session.state
  const events = h.events.slice()
  await h.session.saveAndReload(bootId)
  await h.session.resetHome()
  expect(h.events).toEqual(events)
  await h.session.open()
  expect(h.session.state).toBe(previous)
  expect(h.first.stops).toBe(1)
  await held(h)
  h.first.release()
  await retry(h, previous, LOSS, DEADLINE)
  expect(h.boots).toHaveLength(1)
  await h.session.open()
  expect(h.session.state.phase).toBe(Phase.Ready)
  expect(h.session.state.bootId).not.toBe(bootId)
  await h.session.saveAndReload(bootId)
  expect(h.events).not.toContain(FLUSH)
  expect(h.factory.calls).toBe(2)
  await h.session.close()
})

test('settled retention still releases the original grant after a later low-level retry', async () => {
  const h = bounded()
  failOpening(h, new Error(START))
  await h.session.open()
  h.first.unavailable(new Error(STOP))
  await delivered()
  unavailable(h, START, DEADLINE, STOP)
  await held(h)
  const previous = h.session.state
  await h.session.open()
  expect(h.first.stops).toBe(1)
  expect(h.factory.calls).toBe(1)
  expect(h.first.releaseSubscriptions).toBe(1)
  h.first.stop = () => h.first.release()
  await h.first.dispose()
  await retry(h, previous, START, DEADLINE, STOP)
  expect(h.first.stops).toBe(2)
  await h.session.close()
})

test('closing withdraws recovery but cannot discard the original release subscription', async () => {
  const h = bounded()
  const entered = Promise.withResolvers<void>()
  const opening = Promise.withResolvers<void>()
  h.fs.ready = () => {
    entered.resolve()
    return opening.promise
  }
  const opened = h.session.open()
  await entered.promise
  const closing = h.session.close()
  opening.reject(new Error(START))
  await Promise.all([opened, closing])
  expect(h.options[0]!.workspaceOwnership?.signal?.aborted).toBe(true)
  await held(h)
  expect(h.first.stops).toBe(1)
  diagnostics(h.session.state, DEADLINE)
  await h.session.close()
  const closed = h.session.state
  h.first.release()
  await released(h)
  expect(h.session.state).toBe(closed)
  noSaveClaim(h)
  expect(h.boots).toBeEmpty()
  expect(h.factory.calls).toBe(1)
})

test('a stale release frees only its own lease when another owner has already claimed the page', async () => {
  const h = bounded()
  await lose(h)
  const replacement = new ControlledOwner()
  h.first.release()
  h.claim(replacement)
  await released(h)
  unavailable(h, LOSS, DEADLINE)
  expect(h.seen.some((s) => s.remedy === Remedy.Retry)).toBe(false)
  await h.session.open()
  expect(h.factory.calls).toBe(1)
  expect(replacement.stops).toBe(0)
  const previous = h.session.state
  replacement.release()
  await retry(h, previous, LOSS, DEADLINE)
  await h.session.close()
})

function failedSync() {
  const h = retirement()
  h.first.stop = () => {
    h.first.release()
    throw new Error(SYNC)
  }
  return h
}

async function reopenAfterFailedSync(h: Retirement) {
  noSaveClaim(h)
  await h.session.open()
  expect(h.session.state.phase).toBe(Phase.Ready)
  expect(h.factory.calls).toBe(2)
  await h.session.close()
}

test('a failed final save after real release preserves the error and permits an explicit retry', async () => {
  const h = failedSync()
  failOpening(h, new Error(START))
  await h.session.open()
  await released(h)
  expect(h.session.state.phase).toBe(Phase.Failed)
  expect(h.session.state.remedy ?? Remedy.Retry).toBe(Remedy.Retry)
  diagnostics(h.session.state, START, SYNC)
  await reopenAfterFailedSync(h)
})

test('a failed sync after power-off cannot claim a save even when the page is free', async () => {
  const h = failedSync()
  await h.session.open()
  await h.session.close()
  await released(h)
  expect(h.events).toContain(FLUSH)
  expect(h.session.state).toMatchObject({ phase: Phase.Closed, synced: false })
  diagnostics(h.session.state, SYNC)
  await reopenAfterFailedSync(h)
})

test('a retained corrupt opening cannot erase the workspace, even by direct call', async () => {
  const h = bounded()
  failOpening(h, new VfsError(VfsErrorCode.CorruptDisk, 'waffle-vfs-opfs', START))
  await h.session.open()
  await h.session.eraseWorkspace()
  expect(h.events.some((event) => event.startsWith('erase '))).toBe(false)
  unavailable(h, START, DEADLINE)
  await held(h)
  const previous = h.session.state
  h.first.release()
  await retry(h, previous, START, DEADLINE)
  await h.session.eraseWorkspace()
  expect(h.events.some((event) => event.startsWith('erase '))).toBe(false)
  await h.session.close()
})

test('an erase accepted before leave cannot run under a newly claimed page', async () => {
  const h = retirement()
  failOpening(h, new VfsError(VfsErrorCode.CorruptDisk, 'waffle-vfs-opfs', START))
  await h.session.open()
  expect(h.session.state.remedy).toBe(Remedy.EraseWorkspace)
  const presence = h.presences[0]!
  const finish = presence.holdLeave()
  const erasing = h.session.eraseWorkspace()
  await presence.leaveCalled
  const other = new ControlledOwner()
  h.claim(other)
  finish()
  await delivered()
  expect(h.events.some((event) => event.startsWith('erase '))).toBe(false)
  other.release()
  await delivered()
  await h.session.close()
  await erasing
  expect(h.factory.calls).toBe(1)
  expect(h.events.some((event) => event.startsWith('erase '))).toBe(false)
})

test('a confirmed clear cannot reload the retained document through startFresh or open', async () => {
  const h = bounded()
  await lose(h, OwnerLossReason.StorageLost)
  await h.session.startFresh()
  await h.session.open()
  expect(h.events).not.toContain(RELOAD)
  await held(h)
  unavailable(h, LOSS, DEADLINE)
  await h.session.close()
  h.first.release()
  await released(h)
})

test('verified update evidence cannot turn a held boot failure into a reload offer', async () => {
  const h = bounded()
  const check = Promise.withResolvers<boolean>()
  h.session.observeLoad = async (load, run) => {
    if (load !== SystemLoad.Network) return run()
    throw new FailedLoad(new Error(START), check.promise)
  }
  const opened = h.session.open()
  await h.first.stopping.promise
  check.resolve(true)
  await opened
  const failed = h.session.state
  await h.session.reloadUpdate(failed)
  unavailable(h, START, DEADLINE)
  h.first.release()
  await retry(h, failed, START, DEADLINE)
  await h.session.reloadUpdate(failed)
  expect(h.events).not.toContain(RELOAD)
  await h.session.close()
})

async function acceptUpdate(h: Retirement) {
  const bootId = h.session.state.bootId!
  const boot = h.boots[0]!
  const peer = h.hostHub!.connect({ pid: 1, generation: boot.system.initImageGeneration })
  peer.send('{"role":"init-lifecycle"}\n')
  await peer.readLine()
  const saving = h.session.saveAndReload(bootId)
  const request = await peer.readLine()
  boot.resolveOutcome({ kind: BootOutcomeKind.POWER_ACTION, action: PowerAction.PowerOff })
  expect(JSON.parse(request!)).toMatchObject({
    event: LifecycleEvent.Shutdown,
    mode: PowerAction.PowerOff,
  })
  return { bootId, saving }
}

test('a confirmed power-off and two flushes cannot authorize reload after a failed stop', async () => {
  const h = retirement()
  const error = new AggregateError([new Error(STOP), new Error(SYNC)], 'Runtime disposal failed')
  h.first.stop = () => {
    h.first.unavailable(error)
    throw error
  }
  await h.session.open()
  const { bootId, saving } = await acceptUpdate(h)
  await saving
  expect(h.events.filter((event) => event === FLUSH)).toHaveLength(2)
  unavailable(h, STOP, SYNC)
  await held(h)
  const previous = h.session.state
  await h.session.saveAndReload(bootId)
  expect(h.first.stops).toBe(1)
  h.first.stop = () => h.first.release()
  await h.first.dispose()
  await retry(h, previous, STOP, SYNC)
  await h.session.saveAndReload(bootId)
  expect(h.events).not.toContain(RELOAD)
  await h.session.close()
})

test('a replacement during presence leave invalidates an otherwise clean update', async () => {
  const h = retirement()
  await h.session.open()
  const presence = h.presences[0]!
  const finish = presence.holdLeave()
  const { saving } = await acceptUpdate(h)
  await presence.leaveCalled
  const other = new ControlledOwner()
  h.claim(other)
  finish()
  await saving
  expect(h.events.filter((event) => event === FLUSH)).toHaveLength(2)
  expect(h.events).not.toContain(RELOAD)
  expect(h.session.state.reloading).not.toBe(true)
  expect(other.stops).toBe(0)
  other.release()
  await delivered()
  expect(h.events).not.toContain(RELOAD)
  await h.session.close()
})

test('a failed stop disarms superseded recovery even when the old presence ends', async () => {
  const h = retirement()
  const error = new Error(STOP)
  h.first.stop = () => {
    h.first.unavailable(error)
    throw error
  }
  await lose(h, OwnerLossReason.Superseded)
  h.presences[0]!.end(error)
  await delivered()
  expect(h.presences).toHaveLength(1)
  expect(h.factory.calls).toBe(1)
  unavailable(h, LOSS, STOP)
  await held(h)
  const previous = h.session.state
  h.first.release()
  await retry(h, previous, LOSS, STOP)
  expect(h.boots).toHaveLength(1)
  await h.session.close()
})

test('an abandoned opening waits for the kernel to call start again, exactly once', async () => {
  const h = bounded()
  const { opened, presence } = await joining(h)
  h.presenceControl.abandonStarts = 1
  failOpening(h, new Error('Hidden while opening'))
  presence.start()
  await h.first.stopping.promise
  await delivered()
  expect(presence.state.role).toBe(PresenceRole.Joining)
  presence.set(WAITING)
  expect(h.session.state).toMatchObject({ phase: Phase.Booting, wait: Wait.Retirement })
  expect(h.session.state.message).toBeTruthy()
  expect(h.session.state.remedy).toBeUndefined()
  expect(presence.starts).toBe(1)
  const repeated = h.session.open()
  await held(h)
  h.first.release()
  await released(h)
  expect(h.factory.calls).toBe(1)
  expect(h.boots).toBeEmpty()
  presence.start()
  await Promise.all([opened, repeated])
  expect(h.session.state.phase).toBe(Phase.Ready)
  expect(h.session.state.wait).toBeUndefined()
  expect(h.seen.some((s) => s.phase === Phase.Failed)).toBe(false)
  expect(presence.starts).toBe(2)
  expect(h.presences).toHaveLength(1)
  expect(h.factory.calls).toBe(2)
  expect(h.boots).toHaveLength(1)
  await h.session.close()
})

test('a page claimed during the running lock request blocks even the first factory call', async () => {
  const h = retirement()
  const other = new ControlledOwner()
  const granted = Promise.withResolvers<void>()
  const { acquire } = h.platform.site
  h.platform.site.acquire = async (signal) => {
    const unlock = await acquire(signal)
    h.claim(other)
    granted.resolve()
    return unlock
  }
  const opened = h.session.open()
  await granted.promise
  await delivered()
  expect(h.factory.calls).toBe(0)
  await h.session.close()
  await opened
  other.release()
  await released(h)
  expect(h.session.state.phase).toBe(Phase.Closed)
  expect(h.factory.calls).toBe(0)
  expect(other.stops).toBe(0)
})

test('a withdrawn pre-launch wait clears on Joining and cannot start over a follower', async () => {
  const h = retirement()
  const { presence, opened } = await joining(h)
  const old = new ControlledOwner()
  h.claim(old)
  presence.set(WAITING)
  expect(h.session.state.wait).toBe(Wait.Retirement)
  presence.set({ role: PresenceRole.Joining })
  expect(h.session.state.wait).toBeUndefined()
  presence.set(WAITING)
  presence.follow()
  await opened
  old.release()
  await delivered()
  expect(h.session.state.phase).toBe(Phase.Following)
  expect(h.session.state.wait).toBeUndefined()
  expect(presence.starts).toBe(0)
  expect(h.factory.calls).toBe(0)
  expect(h.grants).toBeEmpty()
  await h.session.close()
})

test('an unavailable pre-launch owner ends presence without a launch or an automatic restart', async () => {
  const h = retirement()
  const { presence, opened } = await joining(h)
  const old = new ControlledOwner()
  h.claim(old)
  presence.set(WAITING)
  const error = new Error(STOP)
  const stale = presence.onChange!
  old.unavailable(error)
  presence.end(error)
  await opened
  unavailable(h, STOP)
  const previous = h.session.state
  stale(WAITING)
  expect(h.session.state).toBe(previous)
  old.release()
  await delivered()
  expect(h.session.state).not.toBe(previous)
  expect(h.session.state).toMatchObject({ phase: Phase.Failed, remedy: Remedy.Retry })
  diagnostics(h.session.state, STOP)
  expect(h.grants).toBeEmpty()
  expect(h.factory.calls).toBe(0)
  expect(presence.starts).toBe(0)
  expect(h.presences).toHaveLength(1)
  await h.session.close()
})

test('an ended membership cannot revive a retirement wait after close or during a new boot', async () => {
  const h = retirement()
  const { opened, presence } = await joining(h)
  const old = new ControlledOwner()
  h.claim(old)
  presence.set(WAITING)
  const stale = presence.onChange!
  await h.session.close()
  await opened
  old.release()
  stale(WAITING)
  await delivered()
  expect(h.session.state.phase).toBe(Phase.Closed)
  expect(h.factory.calls).toBe(0)
  h.presenceControl.autoStart = true
  await h.session.open()
  const ready = h.session.state
  expect(ready.phase).toBe(Phase.Ready)
  stale(WAITING)
  stale({ role: PresenceRole.Ended, error: new Error(STOP) })
  await delivered()
  expect(h.session.state).toBe(ready)
  expect(h.factory.calls).toBe(1)
  expect(h.boots).toHaveLength(1)
  await h.session.close()
})

test('presence and Session share the same stop even after its deadline', async () => {
  const h = bounded()
  await h.session.open()
  await delivered()
  const leader = h.presences[0]!.runtime!
  const closing = h.session.close()
  await expect(leader.dispose()).rejects.toThrow(DEADLINE)
  await closing
  await expect(leader.dispose()).rejects.toThrow(DEADLINE)
  unavailable(h, DEADLINE)
  expect(h.first.stops).toBe(1)
  await held(h)
  h.first.release()
  await released(h)
  await h.session.close()
})

test('a replacement before disposal rejects cannot inherit the old running lock', async () => {
  const h = retirement()
  const next = new ControlledOwner()
  h.first.stop = () => {
    h.first.release()
    h.claim(next)
    throw new Error(SYNC)
  }
  await lose(h)
  await released(h)
  unavailable(h, LOSS, SYNC)
  const previous = h.session.state
  next.release()
  await retry(h, previous, LOSS, SYNC)
  expect(next.stops).toBe(0)
  await h.session.close()
})

test('a released running loss still reports the independent failed save', async () => {
  const h = failedSync()
  await lose(h)
  await released(h)
  expect(h.session.state.remedy).toBe(Remedy.Retry)
  diagnostics(h.session.state, LOSS, SYNC)
  noSaveClaim(h)
  await h.session.close()
})

test('a retired owner cannot run a previously accepted handoff retry after leave', async () => {
  const h = retirement()
  const { opened, presence } = await joining(h)
  const finish = presence.holdLeave()
  failOpening(h, new VfsError(VfsErrorCode.StorageHandoffTimeout, 'waffle-vfs-opfs', START))
  presence.start()
  await presence.leaveCalled
  const next = new ControlledOwner()
  h.claim(next)
  finish()
  await opened
  unavailable(h)
  expect(h.presences).toHaveLength(1)
  next.release()
  await released(h)
  expect(h.factory.calls).toBe(1)
  expect(h.session.state.remedy).toBe(Remedy.Retry)
  await h.session.close()
})

test('an ended abandoned opening keeps its failure and the failed stop after a hide', async () => {
  const h = bounded()
  const { opened, presence } = await joining(h)
  h.presenceControl.abandonStarts = 1
  failOpening(h, new Error(START))
  presence.start()
  await h.first.stopping.promise
  await delivered()
  presence.set(WAITING)
  presence.set({ role: PresenceRole.Joining })
  presence.set(WAITING)
  const error = new Error(STOP)
  h.first.unavailable(error)
  presence.end(error)
  await opened
  unavailable(h, START, DEADLINE, STOP)
  const previous = h.session.state
  h.first.release()
  await retry(h, previous, START, DEADLINE, STOP)
  expect(presence.starts).toBe(1)
  await h.session.close()
})

test('an outstanding host reset is withdrawn at loss before the stopping hook', async () => {
  const h = bounded()
  const question = Promise.withResolvers<AbortSignal>()
  const answer = Promise.withResolvers<boolean>()
  h.session.confirmations = {
    confirmReset(signal) {
      question.resolve(signal)
      return answer.promise
    },
    async confirmClean() {
      return false
    },
  }
  await h.session.open()
  const peer = h.hostHub!.connect({ pid: 9, generation: 1 })
  peer.send('{"cmd":"reset","argv":[],"cwd":"/home/user"}\n')
  const signal = await question.promise
  let withdrawn = false
  h.session.onStopping = async () => {
    withdrawn = signal.aborted
    answer.resolve(true)
  }
  h.fs.ownershipLost = true
  h.fs.onOwnershipLost!({ reason: OwnerLossReason.Fault, message: LOSS })
  await h.first.stopping.promise
  await delivered()
  expect(withdrawn).toBe(true)
  unavailable(h, LOSS, DEADLINE)
  expect(h.events).not.toContain('unlink home/user true')
  h.first.release()
  await released(h)
  await h.session.close()
})

test('a stop during reset keeps a failed reboot from presenting a reset prompt', async () => {
  const h = bounded()
  await h.session.open()
  h.boots[0]!.system.forceStop = async () => {
    throw new Error(STOP)
  }
  await h.session.resetHome()
  unavailable(h, DEADLINE, STOP)
  const previous = h.session.state
  await h.session.resetHome()
  expect(h.session.state).toBe(previous)
  expect(h.events).not.toContain('unlink home/user true')
  h.first.release()
  await retry(h, previous, DEADLINE, STOP)
  await h.session.close()
})

test('even a resolved caller cannot confirm a save before actual release', async () => {
  const h = retirement()
  h.first.stop = () => {}
  await h.session.open()
  await h.session.close()
  unavailable(h)
  await held(h)
  h.first.release()
  await released(h)
  await h.session.close()
})

test('a confirmed clear still needs a fresh request after late physical release', async () => {
  const h = bounded()
  await lose(h, OwnerLossReason.StorageLost)
  const stopped = h.session.state
  h.first.release()
  await h.session.open()
  await retry(h, stopped, LOSS, DEADLINE)
  await h.session.startFresh()
  expect(h.events).not.toContain(RELOAD)
  await h.session.open()
  expect(h.events.filter((event) => event === RELOAD)).toHaveLength(1)
  expect(h.factory.calls).toBe(1)
  await h.session.close()
})

test('a failed reset loses its old prompt when presence ends and disposal is retained', async () => {
  const h = bounded()
  await h.session.open()
  const unlink = h.root.unlink
  h.root.unlink = async (path, options) => {
    await unlink(path, options)
    throw new Error(START)
  }
  await h.session.resetHome()
  expect(h.session.state.resetFailed).toBe(true)
  h.presences[0]!.end(new Error(LOSS))
  await h.first.stopping.promise
  await delivered()
  const failed = h.session.state
  expect(failed).toMatchObject({ phase: Phase.Failed, remedy: Remedy.Unavailable })
  expect(failed.resetFailed).toBeUndefined()
  diagnostics(failed, START, LOSS, DEADLINE)
  expect(failed.detail).not.toContain('Confirm reset')
  await h.session.resetHome()
  expect(h.session.state).toBe(failed)
  expect(h.events.filter((event) => event === 'unlink home/user true')).toHaveLength(1)
  h.first.release()
  await retry(h, failed, START, LOSS, DEADLINE)
  await h.session.close()
})

test('an ended membership during startup waits for that start to report its own stop', async () => {
  const h = bounded()
  const entered = Promise.withResolvers<void>()
  const boot = Promise.withResolvers<void>()
  h.fs.ready = () => {
    entered.resolve()
    return boot.promise
  }
  const opening = h.session.open()
  await entered.promise
  h.presences[0]!.end(new Error(LOSS))
  expect(h.session.state.phase).toBe(Phase.Booting)
  boot.reject(new Error(START))
  await opening
  unavailable(h, START, LOSS, DEADLINE)
  await held(h)
  h.first.release()
  await released(h)
  await h.session.close()
})

test('a superseded runtime that released before rejecting still hands off once', async () => {
  const h = failedSync()
  await lose(h, OwnerLossReason.Superseded)
  await released(h)
  diagnostics(h.session.state, SYNC)
  const next = Promise.withResolvers<void>()
  h.session.onChange = (state) => {
    if (state.phase === Phase.Ready) next.resolve()
  }
  h.presences[0]!.rejoin()
  await next.promise
  expect(h.presences).toHaveLength(1)
  expect(h.boots).toHaveLength(2)
  expect(h.factory.calls).toBe(2)
  expect(h.session.state.message).toContain('restarted here')
  await h.session.close()
})

test('an ordinary boot holds one claim through disposal and its successor gets a new one', async () => {
  const h = fixture()
  const read = h.platform.runtimeAvailability
  expect(read().state).toBe(RuntimeAvailabilityState.Free)
  await h.session.open()
  const owner = read()
  if (owner.state !== RuntimeAvailabilityState.Held) throw new Error('Missing live claim')
  expect(h.first.releaseSubscriptions).toBe(1)
  const finish = Promise.withResolvers<void>()
  h.runtime.dispose = () => finish.promise
  const closing = h.session.close()
  await h.first.stopping.promise
  expect(read()).toBe(owner)
  finish.resolve()
  await closing
  expect(read().state).toBe(RuntimeAvailabilityState.Free)
  await h.session.open()
  const next = read()
  if (next.state !== RuntimeAvailabilityState.Held) throw new Error('Missing successor claim')
  expect(next.released).not.toBe(owner.released)
  await h.session.close()
})

test('a returned runtime without a page claim cannot boot the guest', async () => {
  const h = fixture()
  h.platform.runtimeAvailability = () => ({ state: RuntimeAvailabilityState.Free })
  await h.session.open()
  expect(h.boots).toBeEmpty()
  expect(h.events).not.toContain('ready')
  expect(h.session.state.phase).toBe(Phase.Failed)
  expect(h.first.stops).toBe(1)
  await h.session.close()
})

/** PagePresence can rejoin before the reset sees the result of its own disposal. */
async function followDuringReset(h: Retirement) {
  const presence = h.presences[0]!
  const leader = presence.runtime!
  const view = new View()
  const remote = view.terminal('console')
  view.publish({ console: remote.id, extras: [] })
  view.grant(remote)
  h.session.output = mirrorDisplay()
  const start = h.seen.length
  const follow = () => {
    presence.rejoin(false)
    presence.view = view
    presence.follow()
    return {
      role: presence.state.role,
      phase: h.session.state.phase,
      mirrored: Boolean(h.session.mirrors),
      sameReset: h.session.resetHome() === reset,
    }
  }
  const stop = h.first.stop
  let observed: Promise<ReturnType<typeof follow>> | undefined
  h.first.stop = () => {
    h.fs.ownershipLost = true
    h.fs.onOwnershipLost!({ reason: OwnerLossReason.Superseded, message: LOSS })
    observed = leader.dispose().then(follow, follow)
    stop()
  }
  const reset = h.session.resetHome()
  await reset
  await delivered()
  const phases = h.seen.slice(start).map((state) => state.phase)
  return { observed: await observed, phases, remote }
}

const PENDING_RESET = {
  role: PresenceRole.Follower,
  phase: Phase.Resetting,
  mirrored: false,
  sameReset: true,
} as const

test('a released supersession during reset admits the follower only after disposal', async () => {
  const h = retirement()
  await h.session.open()
  await delivered()
  const { observed, phases } = await followDuringReset(h)
  expect({ observed, phases }).toEqual({
    observed: PENDING_RESET,
    phases: [Phase.Resetting, Phase.Closed, Phase.Following],
  })
  await released(h)
  expect(h.session.mirrors?.console).toBeDefined()
  expect(h.presences[0]!.leaves).toBe(0)
  await h.session.close()
})

/** As in PagePresence.storageEnded, a superseded leader rejoins even if its stop rejected. */
async function supersededWhileRetained(h: Retirement, reset: boolean) {
  await h.session.open()
  await delivered()
  const presence = h.presences[0]!
  const finish = presence.holdLeave()
  if (reset) {
    const { observed, phases, remote } = await followDuringReset(h)
    expect({ observed, phases, closes: remote.closes }).toEqual({
      observed: PENDING_RESET,
      phases: [Phase.Resetting, Phase.Failed],
      closes: 0,
    })
  } else {
    const leader = presence.runtime!
    h.fs.ownershipLost = true
    h.fs.onOwnershipLost!({ reason: OwnerLossReason.Superseded, message: LOSS })
    const rejoined = await leader.dispose().catch(() => {
      if (presence.state.role === PresenceRole.Ended) return
      presence.rejoin(false)
      const waiting = presence.waitForRetirement(h.platform.runtimeAvailability)
      return { role: presence.state.role, waiting }
    })
    await delivered()
    expect(rejoined?.role).toBe(PresenceRole.Starting)
    expect(rejoined?.waiting.aborted).toBe(true)
  }
  unavailable(h, LOSS, DEADLINE)
  await held(h)
  expect(presence.state.role).toBe(PresenceRole.Ended)
  expect(presence.leaves).toBe(1)
  expect(h.first.stops).toBe(1)
  expect(h.first.releaseSubscriptions).toBe(1)
  const previous = h.session.state
  h.first.release()
  await retry(h, previous, LOSS, DEADLINE)
  expect(presence.starts).toBe(1)
  const opening = h.session.open()
  await delivered()
  expect(presence.left).toBe(false)
  expect(h.presences).toHaveLength(1)
  expect(h.factory.calls).toBe(1)
  finish()
  await opening
  expect(presence.left).toBe(true)
  expect(presence.leaves).toBe(1)
  expect(h.presences).toHaveLength(2)
  expect(h.boots).toHaveLength(2)
  await h.session.close()
}

test('a retained supersession withdraws a rejoined retirement wait before Retry', () =>
  supersededWhileRetained(bounded(), false))

test('a retained supersession during reset withdraws the rejoined follower before Retry', () =>
  supersededWhileRetained(bounded(), true))

const CLEARED = 'The opening filesystem lost its storage'
const EndCause = {
  Failure: 'generic failure',
  Presence: 'presence loss',
  Following: 'presence loss while following',
  Filesystem: 'filesystem loss',
} as const

for (const [source, remedy] of [
  [EndCause.Failure, Remedy.Retry],
  [EndCause.Presence, Remedy.StartFresh],
  [EndCause.Following, Remedy.StartFresh],
  [EndCause.Filesystem, Remedy.StartFresh],
] as const) {
  test(`early Ended with ${source} and a released sync failure offers ${remedy}`, async () => {
    const h = failedSync()
    const error = new Error(LOSS)
    const following = source === EndCause.Following
    if (source === EndCause.Presence || following)
      Object.assign(error, { code: VfsErrorCode.OwnerLost })
    if (following) h.runtime.dispose = async () => h.presences[0]!.end(error)
    h.fs.ready = async () => {
      if (following) h.presences[0]!.follow()
      else h.presences[0]!.end(error)
      if (source === EndCause.Filesystem)
        h.fs.onOwnershipLost!({ reason: OwnerLossReason.StorageLost, message: CLEARED })
      throw new Error(START)
    }
    await h.session.open()
    await released(h)
    if (following) expect(h.seen.map((state) => state.phase)).toContain(Phase.Following)
    noSaveClaim(h)
    const confirmed = remedy === Remedy.StartFresh
    expect(h.session.state).toMatchObject({ phase: Phase.Failed, remedy })
    expect(h.session.state.code).toBe(confirmed ? VfsErrorCode.OwnerLost : undefined)
    diagnostics(h.session.state, START, LOSS, SYNC)
    if (source === EndCause.Filesystem) diagnostics(h.session.state, CLEARED)
    expect(h.first.stops).toBe(1)
    expect(h.factory.calls).toBe(1)
    expect(h.presences).toHaveLength(1)
    expect(h.boots).toBeEmpty()
    await h.session.startFresh()
    expect(h.events.filter((event) => event === RELOAD)).toHaveLength(confirmed ? 1 : 0)
    await h.session.close()
  })
}
