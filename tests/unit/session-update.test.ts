import { expect, test } from 'bun:test'
import {
  BootOutcomeKind,
  OwnerLossReason,
  PowerAction,
  VfsErrorCode,
  type BootOutcome,
} from '@waffle-os/runtime'
import { Mode } from '../../src/session/catalog'
import { decode, encode, rooted, stat, write } from '../../src/session/disk'
import { LifecycleEvent } from '../../src/session/host-control'
import { Phase, Remedy, type State } from '../../src/session/state'
import { fixture, RELOAD, type MockLocalClient } from './fixture'

type Harness = ReturnType<typeof fixture>

const POWER_OFF = { kind: BootOutcomeKind.POWER_ACTION, action: PowerAction.PowerOff } as const
const PANIC = {
  kind: BootOutcomeKind.INIT_EXITED,
  exit: { kind: 'exited', code: 7, status: 7 << 8 },
} as const
const STAYED = 'The page did not reload'
const SKIPPED = 'Could not confirm the final save. Waffle did not reload.'
const FLUSH = 'flush'
const DISPOSE = 'dispose'
const LEFT = 'left presence'

async function live() {
  const harness = fixture()
  const { session, platform, events } = harness
  // An unexpected navigation must fail an assertion even on paths that await reload forever.
  platform.site.reload = async () => {
    events.push(RELOAD)
    throw new Error(STAYED)
  }
  await session.open()
  expect(session.state.phase).toBe(Phase.Ready)
  const bootId = session.state.bootId!
  events.length = 0
  return { harness, session, bootId }
}

function park({ fs, options }: Harness, parked: boolean) {
  fs.state = { status: 'ready', parked }
  options.at(-1)!.filesystem!.onStateChange!(fs.state)
}

function holdNextFlush({ fs }: Harness) {
  const entered = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  const flush = fs.flush
  fs.flush = async () => {
    fs.flush = flush
    entered.resolve()
    await held.promise
    await flush()
  }
  return { entered: entered.promise, release: held.resolve }
}

async function register({ hostHub, boots }: Harness) {
  const peer = hostHub!.connect({ pid: 1, generation: boots[0]!.system.initImageGeneration })
  peer.send('{"role":"init-lifecycle"}\n')
  await peer.readLine()
  return peer
}

/** Reply only after Session has asked this boot to power off. */
async function retire(harness: Harness, peer: MockLocalClient, result: BootOutcome | Error) {
  const request = await peer.readLine()
  const boot = harness.boots[0]!
  if (result instanceof Error) boot.rejectOutcome(result)
  else boot.resolveOutcome(result)
  expect(JSON.parse(request!)).toMatchObject({
    event: LifecycleEvent.Shutdown,
    mode: PowerAction.PowerOff,
  })
}

function expectNoReload({ session, events, presences, options }: Harness, reason?: string) {
  const { state } = session
  expect(events).not.toContain(RELOAD)
  expect(state.phase).toBe(Phase.Closed)
  expect(state.closing).toBeUndefined()
  expect(state.remedy).not.toBe(Remedy.Reload)
  if (reason) expect([state.message, state.saveError].join(' ')).toContain(reason)
  expect(events.filter((event) => event === DISPOSE)).toHaveLength(1)
  expect(presences[0]!.left).toBe(true)
  expect(options).toHaveLength(1)
}

test('an offer from the previous boot and one accepted while parked cannot save or close', async () => {
  const { harness, session, bootId } = await live()
  await session.close()
  await session.open()
  const current = session.state.bootId!
  expect(current).not.toBe(bootId)
  harness.events.length = 0
  await session.saveAndReload(bootId)
  park(harness, true)
  await session.saveAndReload(current)
  expect(harness.events).toEqual([])
  expect(session.state).toMatchObject({ phase: Phase.Ready, bootId: current, parked: true })
  await session.close()
})

test('an older successful save cannot cover a failed preflight, and retry is explicit', async () => {
  const { harness, session, bootId } = await live()
  const { fs, events } = harness
  const held = holdNextFlush(harness)
  const older = session.checkpoint()
  await held.entered
  const flush = fs.flush
  const reason = 'Quota exhausted during preflight'
  fs.flush = async () => {
    fs.flush = flush
    events.push(reason)
    throw new Error(reason)
  }
  const saving = session.saveAndReload(bootId)
  held.release()
  expect(await older).toEqual({ ok: true })
  await saving
  expect(events).toEqual([FLUSH, reason])
  expect(session.state).toMatchObject({ phase: Phase.Ready, bootId })
  expect(session.state.saveError).toContain(reason)
  expect(session.attached).toBe(true)

  const peer = await register(harness)
  const retry = session.saveAndReload(bootId)
  await retire(harness, peer, POWER_OFF)
  await retry
  expect(events).toEqual([FLUSH, reason, FLUSH, FLUSH, DISPOSE, RELOAD])
})

test('the last flush sees the shutdown write after the console drains, then disposal and leave finish before reload', async () => {
  const { harness, session, bootId } = await live()
  const { fs, events, presences, boots } = harness
  const disk = await harness.disk
  const peer = await register(harness)
  const path = 'home/user/last-write'
  const content = 'written after preflight'
  const snapshots: { text?: string; drained: boolean }[] = []
  const flush = fs.flush
  fs.flush = async () => {
    const drained = boots[0]!.consoleHandle.drained
    const text = await rooted(disk, async (root) => {
      if (await stat(root, path)) return decode((await root.readFile(path)).bytes)
      return undefined
    })
    snapshots.push({ text, drained })
    await flush()
  }
  session.onStopping = () =>
    rooted(disk, (root) =>
      write(root, path, encode(content), Mode.Data, new AbortController().signal),
    )
  const presence = presences[0]!
  const release = presence.holdLeave()
  const leave = presence.leave.bind(presence)
  presence.leave = async () => {
    await leave()
    events.push(LEFT)
  }
  const saving = session.saveAndReload(bootId)
  try {
    await retire(harness, peer, POWER_OFF)
    await presence.leaveCalled
    expect(events).toEqual([FLUSH, FLUSH, DISPOSE])
  } finally {
    release()
  }
  await saving
  expect(snapshots).toEqual([
    { text: undefined, drained: false },
    { text: content, drained: true },
  ])
  expect(events).toEqual([FLUSH, FLUSH, DISPOSE, LEFT, RELOAD])
  expect(session.state.remedy).toBe(Remedy.Reload)
  expect(harness.options).toHaveLength(1)
})

test('duplicate accepts join one save and one pending navigation', async () => {
  const { harness, session, bootId } = await live()
  const { events, platform } = harness
  const peer = await register(harness)
  const started = Promise.withResolvers<void>()
  const navigation = Promise.withResolvers<never>()
  platform.site.reload = () => {
    events.push(RELOAD)
    started.resolve()
    return navigation.promise
  }
  const first = session.saveAndReload(bootId)
  const duplicate = session.saveAndReload(bootId)
  await retire(harness, peer, POWER_OFF)
  await Promise.race([started.promise, first])
  const during = session.open()
  const last = session.saveAndReload(bootId)
  if (events.includes(RELOAD)) navigation.reject(new Error(STAYED))
  await Promise.all([first, duplicate, last, during])
  if (harness.presences.length > 1) await session.close()
  expect(events).toEqual([FLUSH, FLUSH, DISPOSE, RELOAD])
  expect(duplicate).toBe(first)
  expect(last).toBe(first)
  expect(harness.options).toHaveLength(1)
  expect(session.state.remedy).toBe(Remedy.Reload)
})

test('the queued final Closed observer cannot reopen the session before reload', async () => {
  const { harness, session, bootId } = await live()
  const peer = await register(harness)
  let opening: Promise<void> | undefined
  session.onChange = (state) => {
    if (state.phase === Phase.Closed && !state.closing) opening ??= session.open()
  }
  const saving = session.saveAndReload(bootId)
  await retire(harness, peer, POWER_OFF)
  await saving
  await opening
  session.onChange = undefined
  if (harness.presences.length > 1) await session.close()
  expect(opening).toBeDefined()
  expect(harness.presences).toHaveLength(1)
  expect(harness.options).toHaveLength(1)
  expect(harness.events).toEqual([FLUSH, FLUSH, DISPOSE, RELOAD])
})

test('a park and resume in one Announcer turn cancels the held preflight on the same boot', async () => {
  const { harness, session, bootId } = await live()
  const held = holdNextFlush(harness)
  const saving = session.saveAndReload(bootId)
  await held.entered
  const seen: State[] = []
  session.onChange = (state) => seen.push(state)
  park(harness, true)
  park(harness, false)
  held.release()
  await saving
  expect(seen.some((state) => state.parked)).toBe(false)
  expect(seen.some((state) => state.parked === false)).toBe(true)
  expect(harness.events).toEqual([FLUSH])
  expect(session.state).toMatchObject({ phase: Phase.Ready, bootId, parked: false })
  expect(session.attached).toBe(true)
  await session.close()
})

function until(harness: Harness, phase: Phase) {
  const reached = Promise.withResolvers<void>()
  harness.session.onChange = (state) => {
    if (state.phase === phase && !state.closing) reached.resolve()
  }
  return reached.promise
}

async function powerOff(harness: Harness) {
  const closed = until(harness, Phase.Closed)
  await harness.session.requestPowerAction(PowerAction.PowerOff)
  await closed
}

function lose(harness: Harness) {
  const failed = until(harness, Phase.Failed)
  harness.fs.ownershipLost = true
  harness.fs.onOwnershipLost!({ reason: OwnerLossReason.Fault, message: 'The disk was lost' })
  return failed
}

for (const [name, interrupt, phase] of [
  ['close', (h: Harness) => h.session.close(), Phase.Closed],
  ['reset', (h: Harness) => h.session.resetHome(), Phase.Ready],
  ['power off', powerOff, Phase.Closed],
  ['ownership loss', lose, Phase.Failed],
] as const) {
  test(`${name} during preflight cannot authorize update navigation`, async () => {
    const { harness, session, bootId } = await live()
    const held = holdNextFlush(harness)
    const saving = session.saveAndReload(bootId)
    await held.entered
    const interrupted = interrupt(harness)
    held.release()
    await Promise.all([interrupted, saving])
    expect(harness.events).not.toContain(RELOAD)
    expect(session.state.phase).toBe(phase)
    if (phase === Phase.Ready) expect(session.state.bootId).not.toBe(bootId)
    await session.close()
  })
}

test('a pending power claim refuses the offer while the boot still looks Ready', async () => {
  const { harness, session, bootId } = await live()
  const peer = await register(harness)
  const powering = powerOff(harness)
  expect(JSON.parse((await peer.readLine())!)).toMatchObject({ mode: PowerAction.PowerOff })
  expect(session.state.phase).toBe(Phase.Ready)
  const saving = session.saveAndReload(bootId)
  harness.boots[0]!.resolveOutcome(POWER_OFF)
  await Promise.all([powering, saving])
  expect(harness.events).toEqual([FLUSH, DISPOSE])
})

for (const [name, outcome, reason] of [
  ['init panic', PANIC, 'Kernel panic: init exited (exit code 7)'],
  ['a forced stop', { kind: BootOutcomeKind.STOPPED }, undefined],
  ['a reboot', { kind: BootOutcomeKind.POWER_ACTION, action: PowerAction.Reboot }, undefined],
  ['a rejected boot result', new Error('Guest result failed'), 'Guest result failed'],
] as const) {
  test(`${name} during shutdown vetoes reload despite two successful flushes`, async () => {
    const { harness, session, bootId } = await live()
    const peer = await register(harness)
    const saving = session.saveAndReload(bootId)
    await retire(harness, peer, outcome)
    await saving
    expect(harness.events.filter((event) => event === FLUSH)).toHaveLength(2)
    expectNoReload(harness, reason)
    expect(session.state.message ?? session.state.saveError).toBeTruthy()
  })
}

test('a successful force stop without an init channel cannot confirm power-off', async () => {
  const { harness, session, bootId } = await live()
  await session.saveAndReload(bootId)
  expect(harness.events).toContain('forceStop')
  expectNoReload(harness)
  expect(session.state.message ?? session.state.saveError).toBeTruthy()
})

test('an unreachable init whose force stop rejects leaves the reason and no reload', async () => {
  const { harness, session, bootId } = await live()
  const reason = 'Force stop failed'
  harness.boots[0]!.system.forceStop = async () => {
    throw new Error(reason)
  }
  await session.saveAndReload(bootId)
  expectNoReload(harness, reason)
})

function rejectStopping({ session }: Harness, error: Error) {
  session.onStopping = async () => {
    throw error
  }
}

function rejectFinalFlush({ session, fs }: Harness, error: Error) {
  session.onStopping = async () => {
    fs.flush = async () => {
      throw error
    }
  }
}

function rejectDispose({ runtime }: Harness, error: Error) {
  const dispose = runtime.dispose
  runtime.dispose = async () => {
    await dispose()
    throw error
  }
}

function rejectLeave({ presences, events }: Harness, error: Error) {
  const presence = presences[0]!
  const leave = presence.leave.bind(presence)
  presence.leave = async () => {
    await leave()
    events.push(LEFT)
    throw error
  }
}

for (const [step, reject] of [
  ['stopping hook', rejectStopping],
  ['final flush', rejectFinalFlush],
  ['runtime disposal', rejectDispose],
  ['presence leave', rejectLeave],
] as const) {
  test(`a rejected ${step} prevents reload after a confirmed power-off`, async () => {
    const { harness, session, bootId } = await live()
    const peer = await register(harness)
    const reason = `Rejected ${step}`
    reject(harness, new Error(reason))
    const saving = session.saveAndReload(bootId)
    await retire(harness, peer, POWER_OFF)
    await saving
    if (reject === rejectLeave)
      expect(harness.events.filter((event) => event === LEFT)).toHaveLength(1)
    expectNoReload(harness, reason)
  })
}

test('a park during shutdown skips the final flush and explains why reload stopped', async () => {
  const { harness, session, bootId } = await live()
  const peer = await register(harness)
  session.onStopping = async () => park(harness, true)
  const saving = session.saveAndReload(bootId)
  await retire(harness, peer, POWER_OFF)
  await saving
  expect(harness.events.filter((event) => event === FLUSH)).toHaveLength(1)
  expectNoReload(harness, SKIPPED)
  expect(session.state.synced).toBe(false)
})

test('ownership loss after the final flush still prevents reload', async () => {
  const { harness, session, bootId } = await live()
  const peer = await register(harness)
  const reason = 'Another owner wrote the workspace'
  const dispose = harness.runtime.dispose
  harness.runtime.dispose = async () => {
    harness.fs.ownershipLost = true
    harness.fs.onOwnershipLost!({ reason: OwnerLossReason.Superseded, message: reason })
    await dispose()
  }
  const saving = session.saveAndReload(bootId)
  await retire(harness, peer, POWER_OFF)
  await saving
  expect(harness.events.filter((event) => event === FLUSH)).toHaveLength(2)
  expectNoReload(harness, reason)
})

test('a failure releasing the running lock cannot be mistaken for complete disposal', async () => {
  const harness = fixture()
  harness.platform.site.acquire = async () => () => {
    throw new Error('Unlock failed')
  }
  await harness.session.open()
  const peer = await register(harness)
  const saving = harness.session.saveAndReload(harness.session.state.bootId!)
  await retire(harness, peer, POWER_OFF)
  await saving
  expectNoReload(harness, 'Unlock failed')
})

test('ordinary close still treats an asynchronously rejected leave as best effort', async () => {
  const { session, harness } = await live()
  rejectLeave(harness, new Error('Leave failed'))
  await session.close()
  expect(session.state).toMatchObject({ phase: Phase.Closed, synced: true })
  expect(session.state.message).toBeUndefined()
  expect(harness.events.filter((event) => event === LEFT)).toHaveLength(1)
})

for (const error of [
  Object.assign(new Error('The workspace belongs to an older page'), {
    code: VfsErrorCode.OwnerLost,
  }),
  new Error('Presence channel failed'),
]) {
  test(`a failed membership prevents navigation after a clean leave: ${error.message}`, async () => {
    const { harness, session, bootId } = await live()
    const peer = await register(harness)
    const stopping = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    session.onStopping = () => {
      stopping.resolve()
      return resume.promise
    }
    const saving = session.saveAndReload(bootId)
    await stopping.promise
    harness.presences[0]!.end(error)
    resume.resolve()
    await retire(harness, peer, POWER_OFF)
    await saving
    expect(harness.events.filter((event) => event === FLUSH)).toHaveLength(2)
    expectNoReload(harness, error.message)
  })
}

test('a clean Ended report during disposal still allows the verified shutdown', async () => {
  const { harness, session, bootId } = await live()
  const peer = await register(harness)
  const dispose = harness.runtime.dispose
  harness.runtime.dispose = async () => {
    harness.presences[0]!.end()
    await dispose()
  }
  const saving = session.saveAndReload(bootId)
  await retire(harness, peer, POWER_OFF)
  await saving
  expect(harness.events).toEqual([FLUSH, FLUSH, DISPOSE, RELOAD])
})
