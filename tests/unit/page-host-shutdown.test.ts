import { expect, mock, spyOn, test } from 'bun:test'
import { HaltReason, Phase, type State } from '../../src/session/state'
import { createShellHost } from '../../src/ui/host'
import { SessionStart } from '../../src/ui/session-start'
import { consoleTarget } from '../../src/ui/console'
import {
  createStubSession,
  desktopPage,
  openControlledFakeTerminal,
  openFakeTerminal,
  setFakeTerminalOpener,
  prepareControlledFakeTerminal,
} from './fixtures/desktop'

await mock.module('../../src/terminal/terminal', () => ({
  openTerminal: openControlledFakeTerminal,
  prepareTerminal: prepareControlledFakeTerminal,
}))

function makeStubSession(settledState: State) {
  let closedCount = 0
  const session = createStubSession(settledState, {
    onClose: () => {
      closedCount++
    },
  })
  return {
    session,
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
    target: consoleTarget,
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

test('shutdown joins the last console write before disposing its one text view', async () => {
  const events: string[] = []
  const output = Promise.withResolvers<void>()
  const drain = Promise.withResolvers<void>()
  setFakeTerminalOpener(async (mount, port) => {
    expect(port.rendererMode).toBe('canvas2d-fill-text')
    const view = await openFakeTerminal(mount, port)
    const close = view.dispose.bind(view)
    return Object.assign(view, {
      async write() {
        events.push('output')
        output.resolve()
        await drain.promise
        events.push('drained')
      },
      dispose() {
        close()
        events.push('dispose')
      },
    })
  })
  try {
    const { host, stub } = await mountHostWithSession({ phase: Phase.Closed })
    const { session } = stub
    session.close = async () => {
      await session.onStopping!()
      await session.output!.write(new TextEncoder().encode('Power off'))
      events.push('closed')
    }
    const closing = host.shutdown()
    expect(host.shutdown()).toBe(closing)
    await output.promise
    expect(events).toEqual(['output'])
    drain.resolve()
    await closing
    expect(events).toEqual(['output', 'drained', 'closed', 'dispose'])
    expect(session.output).toBeUndefined()
    expect(session.onChange).toBeUndefined()
  } finally {
    drain.resolve()
    setFakeTerminalOpener()
  }
})
