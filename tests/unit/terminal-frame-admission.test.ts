import type { TerminalFrame } from '@waffle-os/runtime/workspaces'
import { expect, test } from 'bun:test'
import { ShellReadiness } from '../../src/session/shell-startup'
import { INITIAL_GRID, type MirrorDisplay } from '../../src/session/terminal-display'
import { TerminalIo } from '../../src/session/terminal-io'
import { encode, Remote } from './fixtures/terminal-view'

const FORMAT = 'test state'

function frame(at = 0, text = '', generation = 0) {
  return {
    ...INITIAL_GRID,
    at,
    generation,
    bytes: encode(text),
    isCut: false,
    isCurrent: true,
  } as const
}

function start(at = 0, text = '') {
  return { ...frame(at, text), state: encode('screen'), format: FORMAT }
}

function mirror(display: MirrorDisplay) {
  const remote = new Remote('owner', 'shell', false, () => {})
  const io = new TerminalIo()
  const changes: ShellReadiness[] = []
  const errors: unknown[] = []
  const ended = Promise.withResolvers<void>()
  io.onError = (error) => {
    errors.push(error)
    ended.resolve()
  }
  io.onEnd = ended.resolve
  const signal = io.attachMirror(remote, display, FORMAT, () => changes.push(io.readiness))
  return {
    io,
    signal,
    changes,
    remote,
    writes: remote.writes,
    errors,
    push: (item: TerminalFrame) => remote.frame(item),
    close: () => remote.end(),
    ended: ended.promise,
    async [Symbol.asyncDispose]() {
      await io.closeImmediate()
    },
  }
}

test('each start waits for the current frame, including a final empty resize', async () => {
  const final = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const next = Promise.withResolvers<void>()
  const resumed = Promise.withResolvers<void>()
  const signals: AbortSignal[] = []
  const seen: TerminalFrame[] = []
  const first = { ...start(12, 'x'), isCurrent: false }
  const resize = { ...frame(13, '', 1), cols: 100 }
  const cut = { ...frame(100, '', 2), isCut: true, isCurrent: false } as const
  const last = { ...frame(100, 'modes', 3), cols: 101 }
  const live = { ...frame(105, 'live', 3), cols: 101 }
  await using app = mirror({
    frame(item, signal) {
      signals.push(signal)
      seen.push(item)
      if (item === resize) {
        final.resolve()
        return release.promise
      }
      if (item === last) {
        next.resolve()
        return resumed.promise
      }
    },
  })
  const { io, push, writes, changes } = app
  try {
    push(first)
    push(resize)
    await final.promise
    await io.send(encode('before'))
    expect(io.readiness).toBe(ShellReadiness.Starting)
    expect(writes).toBeEmpty()
    release.resolve()
    expect(await app.signal.ready).toBe(ShellReadiness.Ready)
    await io.send(encode('a'))
    push(cut)
    push(last)
    await next.promise
    expect(signals[0]!.aborted).toBe(true)
    expect(signals[1]).toBe(signals[0]!)
    expect(signals[2]!.aborted).toBe(false)
    expect(signals[3]).toBe(signals[2]!)
    await io.send(encode('during'))
    expect(writes).toEqual([encode('a')])
    resumed.resolve()
    push(live)
    app.close()
    await app.ended
    expect(seen).toEqual([first, resize, cut, last, live])
    expect(changes).toEqual([
      ShellReadiness.Starting,
      ShellReadiness.Ready,
      ShellReadiness.Starting,
      ShellReadiness.Ready,
    ])
    expect(io.readiness).toBe(ShellReadiness.Ended)
    expect(app.errors).toBeEmpty()
  } finally {
    release.resolve()
    resumed.resolve()
  }
})

test('a gap cancels blocked and queued input without waiting for a credit or closing the grant', async () => {
  const gap = Promise.withResolvers<void>()
  const after = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const current = start(30)
  const ordinary = { ...frame(30, 'live'), isCurrent: false }
  const resize = { ...frame(34, '', 1), cols: 100 }
  await using app = mirror({
    frame(item) {
      if (item === current) gap.resolve()
      if (item === resize) {
        after.resolve()
        return release.promise
      }
    },
  })
  app.push(start())
  expect(await app.io.ready).toBe(ShellReadiness.Ready)
  app.remote.credit = 1
  const blocked = app.io.send(encode('old'))
  const queued = app.io.send(encode('stale'))
  await app.remote.blocked.promise
  app.push(current)
  await gap.promise
  await Promise.all([blocked, queued])
  app.remote.acknowledge()
  app.push(ordinary)
  app.push(resize)
  try {
    await after.promise
    expect(app.io.readiness).toBe(ShellReadiness.Ready)
    await app.io.reply(encode('never'))
    await app.io.send(encode('new'))
    expect(app.writes).toEqual([encode('o'), encode('new')])
  } finally {
    release.resolve()
  }
  app.close()
  await app.ended
  expect(app.errors).toBeEmpty()
})

test('withdrawal aborts a pending display and prevents a queued frame from reaching it', async () => {
  const entered = Promise.withResolvers<AbortSignal>()
  const release = Promise.withResolvers<void>()
  const seen: TerminalFrame[] = []
  await using app = mirror({
    frame(item, signal) {
      seen.push(item)
      entered.resolve(signal)
      return release.promise
    },
  })
  app.push(start())
  app.push(frame())
  const signal = await entered.promise
  const closed = app.io.closeImmediate()
  release.resolve()
  expect(signal.aborted).toBe(true)
  expect(await app.signal.ready).toBe(ShellReadiness.Ended)
  await closed
  expect(seen).toHaveLength(1)
  expect(app.changes).toEqual([ShellReadiness.Starting])
})

test('EOF may have no frames and drains the final admitted frame before retiring', async () => {
  await using empty = mirror({
    frame: () => {
      throw new Error('unexpected frame')
    },
  })
  empty.close()
  expect(await empty.signal.ready).toBe(ShellReadiness.Ended)
  expect(empty.errors).toBeEmpty()
  const entered = Promise.withResolvers<AbortSignal>()
  const release = Promise.withResolvers<void>()
  await using app = mirror({
    frame(_, signal) {
      entered.resolve(signal)
      return release.promise
    },
  })
  app.push({ ...frame(), isCut: true })
  app.close()
  const signal = await entered.promise
  release.resolve()
  expect(signal.aborted).toBe(false)
  expect(await app.signal.ready).toBe(ShellReadiness.Ready)
  await app.ended
  expect(app.signal.readiness).toBe(ShellReadiness.Ended)
})

for (const [reason, frames] of Object.entries({
  'missing start': [frame()],
  'foreign format': [{ ...start(), format: 'another' }],
  'lost byte': [start(), frame(1)],
  'duplicate byte': [start(0, 'x'), frame()],
  'skipped generation': [start(), frame(0, '', 2)],
  'unannounced size': [start(), { ...frame(), rows: 32 }],
})) {
  test(`a mirror retires before displaying an invalid interval (${reason})`, async () => {
    const seen: TerminalFrame[] = []
    await using app = mirror({ frame: (item) => void seen.push(item) })
    for (const item of frames) app.push(item)
    await app.ended
    expect(seen).toEqual(frames.slice(0, -1))
    expect(app.errors).toHaveLength(1)
    expect(app.signal.readiness).toBe(ShellReadiness.Ended)
  })
}

test('withdrawal inside a readiness notification wins over the first ready promise', async () => {
  const io = new TerminalIo()
  const remote = new Remote('owner', 'shell', false, () => {})
  const signal = io.attachMirror(remote, { frame() {} }, FORMAT, () => {
    if (io.readiness === ShellReadiness.Ready) void io.closeImmediate()
  })
  try {
    remote.frame(start())
    expect(await signal.ready).toBe(ShellReadiness.Ended)
    expect(signal.readiness).toBe(ShellReadiness.Ended)
    expect(remote.writes).toBeEmpty()
  } finally {
    await io.closeImmediate()
  }
})
