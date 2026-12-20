import { expect, mock, spyOn, test } from 'bun:test'
import type { Session } from '../../src/session/session'
import { HaltReason, Phase, type State } from '../../src/session/state'
import { createShellHost } from '../../src/ui/host'
import { SessionStart } from '../../src/ui/session-start'
import { ShellMode } from '../../src/wm'
import { desktopPage, openFakeTerminal } from './fixtures/desktop'

await mock.module('../../src/terminal/terminal', () => ({ openTerminal: openFakeTerminal }))

function makeStubSession(settledState: State) {
  let closedCount = 0
  const session = {
    state: settledState,
    canRequestTerminal: false,
    mirrors: undefined,
    confirmations: undefined,
    onChange: undefined as ((state: State) => void) | undefined,
    resize() {},
    async close() {
      closedCount++
    },
    async open() {},
    async openWayland() {
      throw new Error('unused')
    },
    async checkpoint() {},
    async requestPowerAction() {},
    async resetHome() {},
    async eraseWorkspace() {},
    async startFresh() {},
    async reloadUpdate() {},
    set output(_sink: unknown) {},
    onPrimaryExited: undefined,
    onOutputError: undefined,
    onSaveError: undefined,
    onStopping: undefined,
    onBeforeLocalConsole: undefined,
    console: { ready: Promise.resolve('ended'), readiness: 'ended' },
  }
  return {
    session: session as unknown as Session,
    get closedCount() {
      return closedCount
    },
  }
}

async function mountHostWithSession(settledState: State) {
  const { roots } = desktopPage()
  const stub = makeStubSession(settledState)
  const open = SessionStart.prototype.open
  using startup = spyOn(SessionStart.prototype, 'open')
  startup.mockImplementation(function (this: SessionStart) {
    return open.call(this, async () => stub.session)
  })
  const host = createShellHost({
    roots,
    mode: ShellMode.Console,
  })
  await host.start()
  return { host, stub }
}

test('PageHost.shutdown() resolves cleanly on HaltReason.InitExited without saveError', async () => {
  const { host, stub } = await mountHostWithSession({
    phase: Phase.Closed,
    haltReason: HaltReason.InitExited,
    message: 'Kernel panic: init exited (status 1)',
  })
  await expect(host.shutdown()).resolves.toBeUndefined()
  expect(stub.closedCount).toBe(1)
})

test('PageHost.shutdown() rejects on real saveError even when haltReason is InitExited', async () => {
  const { host } = await mountHostWithSession({
    phase: Phase.Closed,
    haltReason: HaltReason.InitExited,
    message: 'Kernel panic: init exited (status 1)',
    saveError: 'OPFS flush failed.',
  })
  await expect(host.shutdown()).rejects.toThrow('OPFS flush failed.')
})

test('PageHost.shutdown() rejects on non-InitExited close error message', async () => {
  const { host } = await mountHostWithSession({
    phase: Phase.Closed,
    haltReason: HaltReason.PowerOff,
    message: 'Unexpected close failure.',
  })
  await expect(host.shutdown()).rejects.toThrow('Unexpected close failure.')
})

test('PageHost.shutdown() rejects when session does not settle at Phase.Closed', async () => {
  const { host } = await mountHostWithSession({
    phase: Phase.Failed,
    message: 'Workspace still held by previous owner.',
  })
  await expect(host.shutdown()).rejects.toThrow('Workspace still held by previous owner.')

  const { host: noMessageHost } = await mountHostWithSession({
    phase: Phase.Failed,
  })
  await expect(noMessageHost.shutdown()).rejects.toThrow('Could not close the workspace.')
})
