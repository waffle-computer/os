import { test, expect } from 'bun:test'
import { BootOutcomeKind, PowerAction } from '@waffle-os/runtime'
import { HaltReason, Phase, type State } from '../../src/session/state'
import { fixture, type MockLocalClient } from './fixture'
import { localDisplay } from './fixtures/terminal-display'

type Harness = ReturnType<typeof fixture>

/** Short enough to keep the test quick; the session still adds its full force-stop buffer. */
const SHUTDOWN_TIMEOUT_MS = 10

const Init = {
  /** PID 1 registered and received the request, then never exited. */
  Hung: 'an init that never exits',
  /** PID 1 never registered, so the request was not sent. */
  Unreachable: 'an init that never registered',
} as const
type Init = (typeof Init)[keyof typeof Init]

async function registerInit(harness: Harness): Promise<MockLocalClient> {
  const peer = harness.hostHub!.connect({ pid: 1, generation: 1 })
  peer.send('{"role":"init-lifecycle"}\n')
  await peer.readLine()
  return peer
}

function closedState(harness: Harness) {
  const closed = Promise.withResolvers<State>()
  harness.session.onChange = (state) => {
    if (state.phase === Phase.Closed && !state.closing) closed.resolve(state)
  }
  return closed.promise
}

for (const [mode, haltReason] of [
  [PowerAction.Reboot, HaltReason.Reboot],
  [PowerAction.PowerOff, HaltReason.PowerOff],
  [PowerAction.Halt, HaltReason.Halt],
] as const) {
  for (const init of Object.values(Init) as Init[]) {
    test(`a requested ${mode} that ${init} forces down ends as that ${mode}`, async () => {
      const harness = fixture()
      await harness.session.open()
      const { bootId } = harness.session.state
      const peer = init === Init.Hung ? await registerInit(harness) : undefined
      const closed = closedState(harness)

      const requesting = harness.session.requestPowerAction(mode, SHUTDOWN_TIMEOUT_MS)
      if (peer) {
        expect(JSON.parse((await peer.readLine())!)).toMatchObject({ event: 'shutdown', mode })
      }
      await requesting
      // The guest never completed the request: only the forced stop ended it.
      expect(await harness.boots[0]!.system.result).toEqual({ kind: BootOutcomeKind.STOPPED })
      expect(harness.events).toContain('forceStop')
      // A reboot with no message or save error is what the recovery banner reopens on.
      expect(await closed).toMatchObject({ phase: Phase.Closed, haltReason, synced: true })
      expect(harness.session.state.message).toBeUndefined()
      expect(harness.session.state.saveError).toBeUndefined()
      peer?.close()

      // Opening again boots as after any reboot.
      await harness.session.open()
      expect(harness.session.state.phase).toBe(Phase.Ready)
      expect(harness.session.state.bootId).toBe(bootId! + 1)
      expect(harness.boots).toHaveLength(2)
      await harness.session.close()
    })
  }
}

for (const later of [PowerAction.Reboot, PowerAction.PowerOff]) {
  test(`a ${later} requested while init powers off joins the power-off`, async () => {
    const harness = fixture()
    await harness.session.open()
    const peer = await registerInit(harness)
    const closed = closedState(harness)

    const first = harness.session.requestPowerAction(PowerAction.PowerOff, SHUTDOWN_TIMEOUT_MS)
    expect(JSON.parse((await peer.readLine())!)).toMatchObject({ mode: PowerAction.PowerOff })
    const nextLine = peer.readLine()
    const second = harness.session.requestPowerAction(later, SHUTDOWN_TIMEOUT_MS)

    // Init hangs, so the first request's force timer ends the boot for both.
    await Promise.all([first, second])
    expect(await closed).toMatchObject({ haltReason: HaltReason.PowerOff, synced: true })
    expect(harness.events.filter((event) => event === 'forceStop')).toHaveLength(1)
    // The channel closed without a second request on it.
    expect(await nextLine).toBeUndefined()
  })
}

test('a power request after init closed its channel does not cut its final sync short', async () => {
  const harness = fixture()
  await harness.session.open()
  const peer = await registerInit(harness)
  const closed = closedState(harness)
  const first = harness.session.requestPowerAction(PowerAction.PowerOff)
  await peer.readLine()
  // As init: it closes its host channel, then syncs, then calls reboot(2).
  peer.close()
  await peer.closed

  const second = harness.session.requestPowerAction(PowerAction.Reboot)
  await Bun.sleep(0)
  expect(harness.events).not.toContain('forceStop')
  harness.boots[0]!.resolveOutcome({
    kind: BootOutcomeKind.POWER_ACTION,
    action: PowerAction.PowerOff,
  })
  await Promise.all([first, second])
  expect(await closed).toMatchObject({ haltReason: HaltReason.PowerOff })
  expect(harness.events).not.toContain('forceStop')
})

test('a close during a pending power request ends the boot as a close', async () => {
  const harness = fixture()
  await harness.session.open()
  const peer = await registerInit(harness)
  const requests = [PowerAction.Reboot, PowerAction.Halt].map((mode) =>
    harness.session.requestPowerAction(mode),
  )
  await peer.readLine()

  const closing = harness.session.close()
  // The close still asks init itself to power off.
  expect(JSON.parse((await peer.readLine())!)).toMatchObject({ mode: PowerAction.PowerOff })
  harness.boots[0]!.resolveOutcome({
    kind: BootOutcomeKind.POWER_ACTION,
    action: PowerAction.Reboot,
  })
  await Promise.all([closing, ...requests])
  expect(harness.session.state).toMatchObject({
    phase: Phase.Closed,
    haltReason: HaltReason.PowerOff,
  })
  expect(harness.boots).toHaveLength(1)
})

test('the boot after a requested reboot starts with no power action', async () => {
  const harness = fixture()
  await harness.session.open()
  const rebooted = closedState(harness)
  await harness.session.requestPowerAction(PowerAction.Reboot)
  expect(await rebooted).toMatchObject({ haltReason: HaltReason.Reboot })

  await harness.session.open()
  const closed = closedState(harness)
  harness.boots[1]!.resolveOutcome({ kind: BootOutcomeKind.STOPPED })
  expect(await closed).toMatchObject({ haltReason: HaltReason.Stopped })
})

test('a guest the session stops by force, unrequested, still halts as stopped', async () => {
  const harness = fixture()
  await harness.session.open()
  const closed = closedState(harness)
  harness.boots[0]!.resolveOutcome({ kind: BootOutcomeKind.STOPPED })
  expect(await closed).toMatchObject({ phase: Phase.Closed, haltReason: HaltReason.Stopped })
})

for (const mode of [PowerAction.Reboot, PowerAction.PowerOff]) {
  test(`${mode} keeps a real tty-failed and drops pending and new terminals quietly`, async () => {
    const harness = fixture()
    const { session } = harness
    await session.open()
    const peer = await registerInit(harness)
    const closed = closedState(harness)
    const failures: string[] = []
    const pendingExit = Promise.withResolvers<void>()
    const open = (onExited = () => {}) =>
      session.openExtraTerminal(
        { cols: 80, rows: 24 },
        { output: localDisplay(), onExited, onFailed: (message) => failures.push(message) },
      )
    const first = (await open())!
    await peer.readLine()
    expect(await open(pendingExit.resolve)).not.toBeNull()
    await peer.readLine()
    const failure = {
      event: 'tty-failed',
      tty: first.tty,
      generation: first.generation,
      error: 'Missing shell',
    }
    peer.send(JSON.stringify(failure) + '\n')
    const poweringDown = session.requestPowerAction(mode)
    expect(JSON.parse((await peer.readLine())!)).toMatchObject({ event: 'shutdown', mode })
    expect(session.canRequestTerminal).toBe(false)
    expect(await open()).toBeNull()
    expect(harness.boots[0]!.extraHandles).toHaveLength(2)

    peer.close()
    await pendingExit.promise
    harness.boots[0]!.resolveOutcome({ kind: BootOutcomeKind.POWER_ACTION, action: mode })
    await Promise.all([poweringDown, closed])
    expect(failures).toEqual(['Missing shell'])
    await session.open()
    expect(session.canRequestTerminal).toBe(true)
    await session.close()
  })
}
