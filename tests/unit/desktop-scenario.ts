import { expect, mock, spyOn, test } from 'bun:test'
import { BootOutcomeKind, PowerAction } from '@waffle-os/runtime'
import type { Terminal, TerminalDataEvent } from 'ghostty-webgpu'
import { Announcer } from '../../src/session/announcer'
import type { Session } from '../../src/session/session'
import { LINE_EDITOR_READS, ShellReadiness } from '../../src/session/shell-startup'
import { HaltReason, Phase, type State } from '../../src/session/state'
import { connectInput } from '../../src/terminal/input'
import type { openTerminal } from '../../src/terminal/terminal'
import { FieldEvent } from '../../src/terminal/typing'
import { fixture } from './fixture'
import { desktopPage, Scenario, startConsole } from './fixtures/desktop'
import { encode } from './fixtures/terminal-view'

// Use the page's real typing gates. Only the emulator and its renderer are absent.
async function openView(mount: HTMLElement, port: Parameters<typeof openTerminal>[1]) {
  const textarea = mount.ownerDocument.createElement('textarea')
  mount.append(textarea)
  const terminal = {
    textarea,
    focus: () => textarea.focus(),
    connectInput: () => ({ dispose() {} }),
    onData(listener: (data: TerminalDataEvent) => void) {
      const send = () => {
        listener({ origin: 'input', bytes: encode(textarea.value) })
        textarea.value = ''
      }
      textarea.addEventListener(FieldEvent.Input, send)
      return { dispose: () => textarea.removeEventListener(FieldEvent.Input, send) }
    },
  }
  const input = connectInput(terminal as unknown as Terminal, port)
  return {
    ...input,
    mount,
    clear: input.keys.reset,
    notice() {},
    async write() {},
    geometry: () => ({ columns: 80, rows: 24 }),
    dispose() {
      input.dispose()
      textarea.remove()
    },
  }
}

await mock.module('../../src/terminal/terminal', () => ({ openTerminal: openView }))

function nextClosed(session: Session) {
  const closed = Promise.withResolvers<State>()
  const changed = session.onChange!
  session.onChange = (state) => {
    changed(state)
    if (state.phase !== Phase.Closed || state.closing) return
    session.onChange = changed
    closed.resolve(state)
  }
  return closed.promise
}

const reboot = { kind: BootOutcomeKind.POWER_ACTION, action: PowerAction.Reboot } as const

// Resolve the pending import between publication and delivery to the current listener.
async function connectDuringReboot(
  { session, boots }: ReturnType<typeof fixture>,
  page: ReturnType<typeof desktopPage>,
) {
  const loaded = Promise.withResolvers<Session>()
  const { connected } = await startConsole(loaded.promise)
  const painted = loaded.promise.then(() => ({
    button: page.button(),
    delivered: nextClosed(session),
  }))
  const announce = Announcer.prototype.announce
  using announcements = spyOn(Announcer.prototype, 'announce')
  announcements.mockImplementation(function (this: Announcer, state) {
    if (state.haltReason === HaltReason.Reboot) loaded.resolve(session)
    announce.call(this, state)
  })
  boots[0]!.resolveOutcome(reboot)
  await connected
  return painted
}

test(Scenario.Reboot, async () => {
  const page = desktopPage()
  const harness = fixture()
  const { session, boots } = harness
  await session.open()
  try {
    using opens = spyOn(session, 'open')
    const { button, delivered } = await connectDuringReboot(harness, page)
    const snapshot = await delivered
    expect(session.state).toBe(snapshot)
    expect(opens).not.toHaveBeenCalled()
    expect(snapshot.haltReason).toBe(HaltReason.Reboot)
    expect(page.status.textContent).toBe('System halted.')
    expect(button?.textContent).toBe('Boot')
    expect(page.button()).toBe(button)
    button!.click()
    await opens.mock.results[0]!.value
    expect(boots).toHaveLength(2)
    const closed = nextClosed(session)
    boots[1]!.resolveOutcome(reboot)
    const live = await closed
    expect(live).not.toBe(snapshot)
    expect(live).toEqual(snapshot)
    expect(opens).toHaveBeenCalledTimes(2)
    await opens.mock.results[1]!.value
    expect(boots).toHaveLength(3)
    expect(session.state.phase).toBe(Phase.Ready)
  } finally {
    await session.close()
  }
})

async function expectConsoleInput({ session, boots }: ReturnType<typeof fixture>, command: string) {
  expect(session.state.phase).toBe(Phase.Ready)
  const tty = boots.at(-1)!.consoleHandle
  tty.pushOutput(encode(`${LINE_EDITOR_READS}~ $ `))
  expect(await session.console.ready).toBe(ShellReadiness.Ready)
  // Once the last write completes, the guest has received all earlier input.
  await session.writeInput(encode('last\r'))
  expect(tty.writes).toEqual([encode(command), encode('last\r')])
}

test(Scenario.Fresh, async () => {
  const page = desktopPage()
  const harness = fixture()
  const { session, boots } = harness
  const loaded = Promise.withResolvers<Session>()
  using opens = spyOn(session, 'open')
  const { connected } = await startConsole(loaded.promise)
  try {
    page.type('first\r')
    loaded.resolve(session)
    await connected
    expect(opens).toHaveBeenCalledTimes(1)
    await opens.mock.results[0]!.value
    expect(boots).toHaveLength(1)
    expect(page.button()?.textContent).toBeUndefined()
    await expectConsoleInput(harness, 'first\r')
  } finally {
    await session.close()
  }
})

for (const failed of [false, true]) {
  const label = failed ? 'Retry' : 'Boot'
  test(Scenario[label], async () => {
    const page = desktopPage()
    const harness = fixture()
    const { session, fs } = harness
    await session.open()
    if (failed)
      fs.flush = async () => {
        throw new Error('Save failed.')
      }
    await session.close()
    const loaded = Promise.withResolvers<Session>()
    const { connected } = await startConsole(loaded.promise)
    page.type('old\r')
    loaded.resolve(session)
    await connected
    expect(session.state.phase).toBe(Phase.Closed)
    expect(page.button()?.textContent).toBe(label)
    using opens = spyOn(session, 'open')
    try {
      page.button()!.click()
      page.type('new\r')
      expect(opens).toHaveBeenCalledTimes(1)
      await opens.mock.results[0]!.value
      await expectConsoleInput(harness, 'new\r')
    } finally {
      await session.close()
    }
  })
}
