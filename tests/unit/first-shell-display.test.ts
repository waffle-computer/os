import { BootOutcomeKind, type RootedFilesystem } from '@waffle-os/runtime'
import * as workspaces from '@waffle-os/runtime/workspaces'
import { expect, spyOn, test } from 'bun:test'
import { HostControlServer, LifecycleEvent } from '../../src/session/host-control'
import type { FirstShellDisplay } from '../../src/session/session'
import { ShellReadiness } from '../../src/session/shell-startup'
import { INITIAL_GRID } from '../../src/session/terminal-display'
import { fixture, joining } from './fixture'
import { desktopBoot } from './fixtures/desktop-boot'
import { firstDisplay, TEXT_FORMAT } from './fixtures/terminal-display'
import { encode, geometry, replay, reply } from './fixtures/terminal-view'

const WIDE = { cols: 147, rows: 33 }
const NARROW = { cols: 112, rows: 33 }
const QUERY = encode('\x1b[6n')
const request = { signal: new AbortController().signal, maxBytes: 1024 * 1024 }
type Send = Parameters<FirstShellDisplay['bindReply']>[0]

/** A window adopts this parser after it has started answering console queries. */
function reserve() {
  const screen = firstDisplay()
  const events: string[] = []
  const writing = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  let replyTo: Send
  const display: FirstShellDisplay = {
    ...screen.display,
    proposal: () => WIDE,
    applySize(size) {
      events.push(`size ${size.cols}`)
      screen.display.applySize(size)
    },
    async write(bytes) {
      if (bytes.length === QUERY.length) {
        writing.resolve()
        await finish.promise
      }
      await replyTo?.(reply)
      screen.display.write(bytes)
      events.push('parsed')
    },
    bindReply(send, report) {
      if (send) events.push(report ? 'provisional' : 'adopt')
      else events.push('unbound')
      replyTo = send
    },
    clear() {
      events.push('reset')
      screen.display.clear()
    },
  }
  return { display, writing: writing.promise, release: finish.resolve, events }
}

async function leader(display?: FirstShellDisplay) {
  const app = fixture()
  const { session, platform, boots } = app
  if (display) {
    session.desktop = desktopBoot
    session.prepareFirstShell = async () => display
  }
  using join = spyOn(platform, 'joinWorkspace')
  const { presence, opened } = await joining(app)
  let grants: workspaces.GrantFollower | undefined
  presence.lease = {
    signal: new AbortController().signal,
    publish() {},
    serve: (grant) => {
      grants = grant
    },
  }
  presence.start()
  await opened
  expect(join.mock.calls[0]?.[1].terminalFormat).toBe(TEXT_FORMAT)
  return {
    app,
    session,
    boot: boots[0]!,
    grants: () => grants?.({ id: 'viewer' }).terminals ?? [],
    async [Symbol.asyncDispose]() {
      boots[0]?.resolveOutcome({ kind: BootOutcomeKind.STOPPED })
      await session.close()
    },
  }
}

test('first PTY waits for pending console parsing and resets to its own origin before the first byte', async () => {
  using shared = spyOn(workspaces, 'shareTerminal')
  using control = spyOn(HostControlServer, 'bind')
  const screen = reserve()
  await using live = await leader(screen.display)
  const { session, boot } = live
  const login = session.firstShell!
  const intended = boot.extraHandles[0]!
  const log: Uint8Array[] = []
  const printed = Promise.withResolvers<void>()
  session.output = {
    write(bytes) {
      log.push(bytes)
      if (log.length === 2) printed.resolve()
    },
  }
  try {
    expect(boot.options?.console).toEqual(WIDE)
    boot.consoleHandle.pushOutput(QUERY)
    await screen.writing
    const opening = login.open(geometry, {
      output: screen.display,
      bindReply: screen.display.bindReply,
      onExited() {},
    })
    login.resize(NARROW.cols, NARROW.rows)
    intended.pushOutput(replay)
    control.mock.calls[0]![1].onLifecycleEvent({
      event: LifecycleEvent.TtyStarted,
      tty: intended.slavePath,
      generation: intended.generation,
      pid: 4,
    })
    await Promise.resolve()
    expect(screen.events).toEqual(['provisional', 'size 147'])
    expect(live.grants()).toBeEmpty()
    screen.release()
    const port = await opening
    expect(await login.ready).toBe(ShellReadiness.Ready)
    expect(port?.tty).toBe(intended.slavePath)
    expect(boot.consoleHandle.writes).toEqual([reply])
    expect(intended.writes).toEqual([reply])
    expect(screen.events).toEqual([
      'provisional',
      'size 147',
      'parsed',
      'unbound',
      'adopt',
      'reset',
      'size 147',
      'size 91',
      'size 112',
      'parsed',
    ])
    boot.consoleHandle.pushOutput(encode('system'))
    await printed.promise
    expect(log).toEqual([QUERY, encode('system')])
    const [system, window] = shared.mock.calls.map(([, options]) => options?.checkpoint)
    expect([system?.format, window?.format]).toEqual([TEXT_FORMAT, TEXT_FORMAT])
    expect(await system!.capture(request)).toBeUndefined()
    expect(await window!.capture(request)).toEqual({
      ...NARROW,
      at: replay.length,
      generation: 3,
      state: replay,
    })
    expect(live.grants()).toHaveLength(1)
  } finally {
    screen.release()
  }
})

/** PID 7, init's session-leading child, took the console's /dev/pts/0. */
function findConsoleShell({ fs }: ReturnType<typeof fixture>) {
  const root = fs.root.bind(fs)
  const proc = {
    async *readdir() {
      yield [{ name: encode('7') }]
    },
    async close() {},
  }
  fs.root = (path, options) =>
    path === '/proc' ? Promise.resolve(proc as unknown as RootedFilesystem) : root(path, options)
  Object.assign(fs, { readFile: async () => encode('7 (bash) S 1 7 7 34816 0') })
}

test('fallback shares the complete console only after discovery and adoption', async () => {
  using shared = spyOn(workspaces, 'shareTerminal')
  const screen = firstDisplay()
  using reset = spyOn(screen.display, 'clear')
  await using live = await leader(screen.display)
  findConsoleShell(live.app)
  const { boot, session } = live
  const login = session.firstShell!
  const peer = live.app.hostHub!.connect({ pid: 1, generation: 1 })
  peer.send('{"role":"init-lifecycle"}\n')
  await peer.readLine()
  const printed = Promise.withResolvers<void>()
  session.output = { write: () => printed.resolve() }
  const whole = encode('prefix'.repeat(12000) + new TextDecoder().decode(replay))
  boot.consoleHandle.pushOutput(whole)
  await printed.promise
  expect(live.grants()).toBeEmpty()
  peer.close()
  await peer.closed
  expect(await login.ready).toBe(ShellReadiness.Ready)
  expect(live.grants()).toBeEmpty()
  const port = await login.open(INITIAL_GRID, {
    output: screen.display,
    bindReply: screen.display.bindReply,
    onExited() {},
  })
  expect(port?.tty).toBe('/dev/console')
  await screen.answer(reply)
  expect(boot.consoleHandle.writes).toEqual([reply])
  expect(reset).not.toHaveBeenCalled()
  expect(live.grants()).toHaveLength(1)
  const provider = shared.mock.calls[0]![1]!.checkpoint!
  expect(await provider.capture(request)).toEqual({
    ...INITIAL_GRID,
    generation: 1,
    at: whole.length,
    state: whole,
  })
  await port!.close()
  expect(screen.answer(reply)).toBeUndefined()
  expect(await provider.capture(request)).toBeUndefined()
})

test('a Desktop log follows live changes and keeps its final sink during drain', async () => {
  await using live = await leader(firstDisplay().display)
  const { session, boot } = live
  const { terminal } = boot.consoleHandle
  const draining = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const original = terminal.closeAndDrain.bind(terminal)
  terminal.closeAndDrain = () => {
    draining.resolve()
    return original()
  }
  const prior: Uint8Array[] = []
  const next: Uint8Array[] = []
  const held = encode('held')
  const queued = encode('queued')
  session.output = {
    write(bytes) {
      prior.push(bytes)
      started.resolve()
      return release.promise
    },
  }
  try {
    boot.consoleHandle.pushOutput(held)
    await started.promise
    boot.consoleHandle.pushOutput(queued)
    const closing = session.close()
    await draining.promise
    session.output = { write: (bytes) => void next.push(bytes) }
    release.resolve()
    await closing
    expect(next).toBeEmpty()
    expect(prior).toEqual([held, queued])
  } finally {
    release.resolve()
  }
})

test('an exiting console stays published across a new grant until its output settles', async () => {
  using control = spyOn(HostControlServer, 'bind')
  await using live = await leader()
  const { session, boot } = live
  const report = control.mock.calls[0]![1].onLifecycleEvent
  const printing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const exited = Promise.withResolvers<void>()
  const seen: Uint8Array[] = []
  session.output = {
    write(bytes) {
      seen.push(bytes)
      if (seen.length !== 2) return
      printing.resolve()
      return release.promise
    },
  }
  session.onPrimaryExited = () => exited.resolve()
  try {
    const handle = boot.consoleHandle
    handle.pushOutput(replay)
    await session.console.ready
    const primary = live.grants()[0]!.terminal
    const final = encode('last')
    handle.pushOutput(QUERY)
    await printing.promise
    handle.pushOutput(final)
    report({
      event: LifecycleEvent.TtyExited,
      tty: '/dev/console',
      generation: handle.generation,
      pid: 4,
      status: 0,
    })
    expect(live.grants().map(({ terminal }) => terminal.id)).toEqual([primary.id])
    const port = await session.openExtraTerminal(geometry, {
      output: firstDisplay().display,
      onExited() {},
    })
    const extra = boot.extraHandles[0]!
    report({
      event: LifecycleEvent.TtyStarted,
      tty: extra.slavePath,
      generation: extra.generation,
      pid: 5,
    })
    extra.pushOutput(replay)
    await port!.io.ready
    const after = live.grants()
    expect(after).toHaveLength(2)
    expect(after[0]!.terminal).toBe(primary)
    release.resolve()
    await exited.promise
    expect(seen).toEqual([replay, QUERY, final])
    expect(live.grants()).toEqual([after[1]!])
  } finally {
    release.resolve()
  }
})

test('Console and an extra PTY checkpoint their own accepted bytes and effective grids', async () => {
  using shared = spyOn(workspaces, 'shareTerminal')
  const primary = firstDisplay()
  const extra = firstDisplay()
  const app = fixture()
  const { session, boots } = app
  session.output = primary.display
  session.resize(WIDE.cols, WIDE.rows)
  await session.open()
  try {
    const boot = boots[0]!
    boot.consoleHandle.pushOutput(replay)
    await session.console.ready
    const window = await session.openExtraTerminal(NARROW, { output: extra.display, onExited() {} })
    const second = encode('extra\x1b[?2004h')
    boot.extraHandles[0]!.pushOutput(second)
    await window!.io.ready
    const sources = shared.mock.calls.map(([, options]) => options!.checkpoint!)
    expect(sources.map((provider) => provider.format)).toEqual([TEXT_FORMAT, TEXT_FORMAT])
    expect(await sources[0]!.capture(request)).toEqual({
      ...WIDE,
      generation: 1,
      at: replay.length,
      state: replay,
    })
    expect(await sources[1]!.capture(request)).toEqual({
      ...NARROW,
      generation: 1,
      at: second.length,
      state: second,
    })
  } finally {
    await session.close()
  }
})

test('Desktop joins an abandoned reservation without starting init or binding its parser', async () => {
  const { session, boots } = fixture()
  const requested = Promise.withResolvers<AbortSignal>()
  const prepared = Promise.withResolvers<FirstShellDisplay>()
  const { display } = firstDisplay()
  using binding = spyOn(display, 'bindReply')
  session.desktop = desktopBoot
  session.prepareFirstShell = (signal) => {
    requested.resolve(signal)
    return prepared.promise
  }
  const opening = session.open()
  const signal = await requested.promise
  const closing = session.close()
  prepared.resolve(display)
  await Promise.all([opening, closing])
  expect(signal.aborted).toBe(true)
  expect(binding).not.toHaveBeenCalled()
  expect(boots).toBeEmpty()
})

test('a failed provisional binding closes both masters and a retry reserves a fresh parser', async () => {
  const { session, boots } = fixture()
  const { display } = firstDisplay()
  session.desktop = desktopBoot
  session.prepareFirstShell = async () => ({
    ...display,
    bindReply() {
      throw new Error('cannot answer the console')
    },
  })
  try {
    await session.open()
    expect(session.state.message).toContain('cannot answer the console')
    expect(boots[0]!.consoleHandle.closed).toBe(true)
    expect(boots[0]!.extraHandles[0]!.closed).toBe(true)
    session.prepareFirstShell = async () => firstDisplay().display
    await session.open()
    expect(session.firstShell).toBeDefined()
    expect(boots).toHaveLength(2)
  } finally {
    await session.close()
  }
})
