import { PowerAction } from '@waffle-os/runtime'
import * as workspaces from '@waffle-os/runtime/workspaces'
import {
  PresenceRole,
  type GrantFollower,
  type JsonValue,
  type LeaderLease,
} from '@waffle-os/runtime/workspaces'
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { HostControlServer, LifecycleEvent } from '../../src/session/host-control'
import type { DesktopBoot } from '../../src/session/session'
import type { TerminalIo } from '../../src/session/terminal-io'
import {
  createMockBootedTerminal,
  fixture,
  joining,
  type MockBootedTerminalHandle,
} from './fixture'
import { desktopBoot } from './fixtures/desktop-boot'
import { encode, geometry, replay, reply } from './fixtures/terminal-view'
import { firstDisplay, localDisplay } from './fixtures/terminal-display'

afterEach(() => mock.restore())

function lease() {
  const controller = new AbortController()
  const published: JsonValue[] = []
  const granted: GrantFollower[] = []
  const calls: string[] = []
  const value: LeaderLease = {
    signal: controller.signal,
    publish: (state) => {
      calls.push('publish')
      published.push(state)
    },
    serve: (grant) => {
      calls.push('serve')
      granted.push(grant)
    },
  }
  return {
    value,
    published,
    calls,
    granted,
    end: () => controller.abort(),
    current: () => granted.at(-1)?.({ id: 'page' }).terminals ?? [],
  }
}

async function leader(early = true, desktop?: DesktopBoot) {
  const app = fixture()
  const { session, boots } = app
  const screen = firstDisplay()
  if (desktop) {
    session.desktop = desktop
    session.prepareFirstShell = async () => screen.display
  }
  const { presence, opened } = await joining(app)
  const bind = spyOn(HostControlServer, 'bind')
  const first = lease()
  presence.start()
  if (early) {
    presence.lease = first.value
    presence.set({ role: PresenceRole.Leader })
    expect(first.calls).toEqual([])
  }
  await opened
  const report = bind.mock.calls[0]![1].onLifecycleEvent
  const started = ({ slavePath: tty, generation }: MockBootedTerminalHandle) =>
    report({ event: LifecycleEvent.TtyStarted, tty, generation, pid: 4 })
  const boot = boots[0]!
  return { ...app, presence, first, session, boot, started, report, screen }
}

const empty = { console: null, extras: [] }
const open = { output: localDisplay(), onExited: () => {} }

for (const early of [true, false]) {
  test(`lease ${early ? 'before' : 'after'} Ready publishes only ready shells and serves again on resume`, async () => {
    const { session, first, boot, presence, fs, options } = await leader(early)
    const { bootId } = session.state
    expect(first.published).toEqual(early ? [empty] : [])
    boot.consoleHandle.pushOutput(replay)
    await session.console.ready
    if (!early) {
      expect(first.calls).toEqual([])
      presence.lease = first.value
      presence.set({ role: PresenceRole.Leader })
    }
    const { terminal } = first.current()[0]!
    expect(first.current()).toEqual([{ terminal, writable: true }])
    expect(first.published.at(-1)).toEqual({ console: terminal.id, extras: [] })
    expect(first.calls).toEqual(first.published.flatMap(() => ['publish', 'serve']))
    expect(terminal.local.output.locked).toBe(true)
    expect(boot.consoleHandle.terminal.output.locked).toBe(true)
    first.end()
    presence.lease = undefined
    presence.set({ role: PresenceRole.Parked })
    const park = (parked: boolean) => {
      fs.state = { status: 'ready', parked }
      options[0]!.filesystem!.onStateChange!(fs.state)
    }
    park(true)
    const resumed = lease()
    presence.lease = resumed.value
    presence.set({ role: PresenceRole.Leader })
    expect(resumed.calls).toEqual([])
    park(false)
    expect(session.state.bootId).toBe(bootId)
    expect(resumed.current()[0]?.terminal).toBe(terminal)
    expect(first.current()).toEqual([])
    const closing = session.close()
    expect(resumed.published.at(-1)).toEqual(empty)
    expect(resumed.current()).toEqual([])
    await closing
    expect(boot.consoleHandle.drained).toBe(true)
  })
}

test('Desktop shares its first login window under its title and keeps the system console private', async () => {
  const { session, first, boot, started, screen } = await leader(true, desktopBoot)
  try {
    const login = session.firstShell!
    const tty = boot.extraHandles[0]!
    const opening = login.open(geometry, { ...open, output: screen.display })
    started(tty)
    await opening
    const printed = Promise.withResolvers<void>()
    session.output = { write: () => printed.resolve() }
    boot.consoleHandle.pushOutput(replay)
    await printed.promise
    expect(first.current()).toBeEmpty()
    tty.pushOutput(replay)
    await login.ready
    const grants = first.current()
    expect(grants).toHaveLength(1)
    const { terminal, writable } = grants[0]!
    expect(writable).toBe(true)
    expect(terminal.title).toBe(desktopBoot.firstWindowTitle)
    expect(first.published.at(-1)).toEqual({ console: null, extras: [terminal.id] })
  } finally {
    await session.close()
  }
})

test('extras need successful send, init and prompt in any order, retaining opening order', async () => {
  const { first, session, started, boot } = await leader()
  const one = await session.openExtraTerminal(geometry, { ...open, title: 'Terminal 1' })
  const two = await session.openExtraTerminal(geometry, { ...open, title: 'Terminal 2' })
  const [a, b] = boot.extraHandles
  a!.pushOutput(replay)
  await one!.io.ready
  started(b!)
  expect(first.current()).toEqual([])
  b!.pushOutput(replay)
  await two!.io.ready
  expect(first.current().map(({ terminal }) => terminal.title)).toEqual(['Terminal 2'])
  started(a!)
  expect(first.current().map(({ terminal }) => terminal.title)).toEqual([
    'Terminal 1',
    'Terminal 2',
  ])
  expect(first.published.at(-1)).toEqual({
    console: null,
    extras: first.current().map(({ terminal }) => terminal.id),
  })
  const closing = one!.close()
  expect(first.current()).toHaveLength(1)
  await closing
  const power = session.requestPowerAction(PowerAction.PowerOff)
  expect(first.current()).toEqual([])
  await power
  await session.close()
})

test('an extra keeps its grant and published ID past local EOF until the final answer is queued', async () => {
  const { session, first, boot, started, report } = await leader()
  const queued = Promise.withResolvers<void>()
  const exited = Promise.withResolvers<void>()
  const seen: Uint8Array[] = []
  // Keep the runtime's local stream and EOF. Model a viewer still waiting for its final answer.
  const share = workspaces.shareTerminal
  spyOn(workspaces, 'shareTerminal').mockImplementationOnce((tty, options) => {
    const terminal = share(tty, options)
    return { ...terminal, settled: terminal.settled.then(() => queued.promise) }
  })
  try {
    boot.consoleHandle.pushOutput(replay)
    await session.console.ready
    const port = await session.openExtraTerminal(geometry, {
      output: localDisplay((bytes) => void seen.push(bytes)),
      onExited: exited.resolve,
    })
    const tty = boot.extraHandles[0]!
    started(tty)
    tty.pushOutput(replay)
    await port!.io.ready
    const grants = first.current()
    const primary = grants[0]!
    const extra = grants[1]!
    const console = primary.terminal.id
    const both = { console, extras: [extra.terminal.id] }
    expect(first.published.at(-1)).toEqual(both)
    const publications = first.published.length
    const last = encode('last extra line')
    tty.pushOutput(last)
    report({
      event: LifecycleEvent.TtyExited,
      tty: tty.slavePath,
      generation: tty.generation,
      pid: 4,
      status: 0,
    })
    await exited.promise
    expect(seen).toEqual([replay, last])
    expect(first.current()).toEqual([primary, extra])
    expect(first.published).toHaveLength(publications)
    queued.resolve()
    await extra.terminal.settled
    expect(first.current()).toEqual([primary])
    expect(first.published.slice(publications)).toEqual([{ console, extras: [] }])
    const input = encode('echo alive\r')
    await session.writeInput(input)
    expect(boot.consoleHandle.writes).toEqual([input])
  } finally {
    queued.resolve()
    await session.close()
  }
})

function delayedOpen() {
  const sending = Promise.withResolvers<void>()
  const result = Promise.withResolvers<boolean>()
  spyOn(HostControlServer.prototype, 'sendOpenTty').mockImplementation(() => {
    sending.resolve()
    return result.promise
  })
  return { sending: sending.promise, finish: result.resolve }
}

test('a query is answered once before open returns, with partial reply writes and no grant yet', async () => {
  const { session, first, boot, started } = await leader()
  const hold = delayedOpen()
  const answered = Promise.withResolvers<void>()
  const bindings: (TerminalIo['reply'] | undefined)[] = []
  const opening = session.openExtraTerminal(geometry, {
    ...open,
    title: 'Terminal 1',
    bindReply: (answer) => bindings.push(answer),
    output: localDisplay(async () => {
      await bindings.at(-1)!(reply)
      answered.resolve()
    }),
  })
  await hold.sending
  const tty = boot.extraHandles[0]!
  const write = tty.terminal.write
  let blocked = true
  tty.terminal.write = (bytes) => (blocked ? 0 : write(bytes.subarray(0, 2)))
  tty.terminal.writable = async () => {
    blocked = false
  }
  started(tty)
  tty.pushOutput(replay)
  await answered.promise
  await Promise.resolve()
  expect(tty.writes).toEqual([reply.slice(0, 2), reply.slice(2, 4), reply.slice(4)])
  expect(first.current()).toEqual([])
  hold.finish(true)
  const port = await opening
  await port!.io.ready
  expect(first.current().map(({ terminal }) => terminal.title)).toEqual(['Terminal 1'])
  await port!.close()
  expect(bindings).toHaveLength(2)
  expect(bindings[1]).toBeUndefined()
  await bindings[0]!(reply)
  expect(tty.writes).toHaveLength(3)
  await session.close()
})

test('cancellation after successful allocation closes that master before sharing or contacting init', async () => {
  const { session, boot } = await leader()
  const master = createMockBootedTerminal('/dev/pts/8', 8)
  const ready = Promise.withResolvers<{ slavePath: string; generation: number }>()
  boot.system.openTerminal = () => ({ ...master.terminal, ready: ready.promise })
  const send = spyOn(HostControlServer.prototype, 'sendOpenTty')
  let cancelled = false
  const opening = session.openExtraTerminal(geometry, { ...open, cancelled: () => cancelled })
  cancelled = true
  ready.resolve(master)
  expect(await opening).toBeNull()
  expect(master.closed).toBe(true)
  expect(master.terminal.output.locked).toBe(false)
  expect(send).not.toHaveBeenCalled()
  await session.close()
})

for (const sent of [true, false]) {
  test(`${sent ? 'cancelled' : 'refused'} during send releases the reply binding and retires once`, async () => {
    const { session, first, boot, started } = await leader()
    const hold = delayedOpen()
    const bindings: boolean[] = []
    let cancelled = false
    const closing = spyOn(HostControlServer.prototype, 'sendCloseTty')
    const opening = session.openExtraTerminal(geometry, {
      ...open,
      cancelled: () => cancelled,
      bindReply: (value) => bindings.push(Boolean(value)),
    })
    await hold.sending
    const tty = boot.extraHandles[0]!
    const drain = spyOn(tty.terminal, 'closeAndDrain')
    cancelled = sent
    hold.finish(sent)
    expect(await opening).toBeNull()
    expect(bindings).toEqual([true, false])
    if (sent) {
      expect(tty.closed).toBe(false)
      started(tty)
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(first.current()).toEqual([])
    expect(drain).toHaveBeenCalledTimes(1)
    expect(closing).toHaveBeenCalledTimes(sent ? 1 : 0)
    await session.close()
  })
}

test('an output rejection before the opener resolves owns retirement through late success', async () => {
  const { session, first, boot } = await leader()
  const hold = delayedOpen()
  const close = spyOn(HostControlServer.prototype, 'sendCloseTty')
  const done = Promise.withResolvers<void>()
  const events: string[] = []
  const opening = session.openExtraTerminal(geometry, {
    bindReply: (answer) => events.push(answer ? 'bound' : 'cleared'),
    output: localDisplay(() => Promise.reject(new Error('reader failed'))),
    onFailed: (reason) => events.push(reason),
    onExited: () => {
      events.push('exit')
      done.resolve()
    },
  })
  await hold.sending
  const tty = boot.extraHandles[0]!
  tty.pushOutput(encode('query'))
  await done.promise
  hold.finish(true)
  expect(await opening).toBeNull()
  expect(close).toHaveBeenCalledTimes(1)
  expect(events).toEqual(['bound', 'cleared', 'reader failed', 'exit'])
  expect(tty.drained).toBe(false)
  expect(first.current()).toEqual([])
  await session.close()
})
