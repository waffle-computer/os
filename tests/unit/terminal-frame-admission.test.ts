import { Errno, VfsErrnoError, type TerminalFrame } from '@waffle-os/runtime/workspaces'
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
  let completions = 0
  io.onError = (error) => {
    errors.push(error)
    ended.resolve()
  }
  io.onEnd = () => {
    completions++
    ended.resolve()
  }
  const signal = io.attachMirror(remote, display, FORMAT, () => changes.push(io.readiness))
  return {
    io,
    signal,
    changes,
    remote,
    writes: remote.writes,
    errors,
    get completions() {
      return completions
    },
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

function suspendedDisplay() {
  const entered = Promise.withResolvers<AbortSignal>()
  const release = Promise.withResolvers<void>()
  const seen: TerminalFrame[] = []
  const display: MirrorDisplay = {
    frame(item, signal) {
      seen.push(item)
      entered.resolve(signal)
      return release.promise
    },
  }
  return { display, seen, entered: entered.promise, release: release.resolve }
}

test('explicit close interrupts a drain and prevents a queued frame from reaching the display', async () => {
  const { display, seen, entered, release } = suspendedDisplay()
  await using app = mirror(display)
  app.push(start())
  app.push(frame())
  const signal = await entered
  const drain = app.io.drainMirror()
  const closed = app.io.closeImmediate()
  release()
  expect(signal.aborted).toBe(true)
  expect(await app.signal.ready).toBe(ShellReadiness.Ended)
  await Promise.all([closed, drain])
  expect(seen).toHaveLength(1)
  expect(app.changes).toEqual([ShellReadiness.Starting, ShellReadiness.Ended])
  expect(app.remote.closes).toBe(1)
  expect(app.completions).toBe(0)
})

test('list removal stops input and waits for the last accepted frame before reusing the primary', async () => {
  const entered = Promise.withResolvers<AbortSignal>()
  const release = Promise.withResolvers<void>()
  const final = Promise.withResolvers<AbortSignal>()
  const acknowledged = Promise.withResolvers<void>()
  const ordinary = { ...frame(0, 'tail'), isCurrent: false }
  const last = { ...frame(4, '', 1), cols: 105 }
  await using app = mirror({
    frame(item, signal) {
      if (item === ordinary) {
        entered.resolve(signal)
        return release.promise
      }
      if (item === last) {
        final.resolve(signal)
        return acknowledged.promise
      }
    },
  })
  const { io, remote } = app
  app.push(start())
  await io.ready
  remote.credit = 0
  const blocked = io.send(encode('old'))
  const queued = io.send(encode('queued'))
  await remote.blocked.promise
  app.push(ordinary)
  const signal = await entered.promise
  const drain = io.drainMirror()
  try {
    expect(io.drainMirror()).toBe(drain)
    expect(io.attached).toBe(false)
    expect(app.changes.at(-1)).toBe(ShellReadiness.Ended)
    expect(signal.aborted).toBe(false)
    await Promise.all([blocked, queued])
    remote.acknowledge()
    await io.send(encode('late'))
    await io.reply(encode('reply'))
    io.resize(94, 30)
    expect(remote.resizes).toEqual([INITIAL_GRID])
    expect(app.writes).toBeEmpty()
    app.push(last)
    app.close()
    release.resolve()
    expect(await final.promise).toBe(signal)
    expect(signal.aborted).toBe(false)
    expect(app.completions).toBe(0)
    expect(remote.closes).toBe(0)
  } finally {
    release.resolve()
    acknowledged.resolve()
  }
  await drain
  expect(signal.aborted).toBe(true)
  expect(app.completions).toBe(1)
  expect(remote.closes).toBe(0)
  expect(app.errors).toBeEmpty()
  const successor = new Remote(remote.id, remote.title, false, () => {})
  io.attachMirror(successor, { frame() {} }, FORMAT, () => {})
  successor.frame(start())
  expect(await io.ready).toBe(ShellReadiness.Ready)
  await io.send(encode('fresh'))
  expect(successor.writes).toEqual([encode('fresh')])
})

test('only clean EOF finishes the current display and closing cancels that wait', async () => {
  const painting = Promise.withResolvers<AbortSignal>()
  const calls: AbortSignal[] = []
  const display: MirrorDisplay = {
    frame() {},
    finish(signal) {
      calls.push(signal)
      painting.resolve(signal)
      return new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
    },
  }
  await using revoked = mirror(display)
  revoked.push(start())
  await revoked.io.ready
  revoked.remote.end(new VfsErrnoError(Errno.EACCES))
  await revoked.ended
  expect(calls).toBeEmpty()

  await using app = mirror(display)
  app.push(start())
  await app.io.ready
  const drain = app.io.drainMirror()
  app.close()
  const signal = await painting.promise
  expect(signal.aborted).toBe(false)
  expect(app.io.readiness).toBe(ShellReadiness.Ended)
  expect(app.completions).toBe(0)
  await app.io.closeImmediate()
  await drain
  expect(signal.aborted).toBe(true)
  expect(calls).toEqual([signal])
  expect(app.errors).toBeEmpty()
})

test('a start accepted after list removal can finish without admitting input', async () => {
  const seen: TerminalFrame[] = []
  await using app = mirror({ frame: (item) => void seen.push(item) })
  const drain = app.io.drainMirror()
  const checkpoint = start(10, 'final')
  app.push(checkpoint)
  app.close()
  await drain
  expect(await app.signal.ready).toBe(ShellReadiness.Ended)
  expect(app.changes).toEqual([ShellReadiness.Ended])
  expect(seen).toEqual([checkpoint])
  expect(app.completions).toBe(1)
})

for (const errno of [Errno.EACCES, Errno.EPIPE]) {
  test(`stream error ${errno} interrupts a suspended display and reports once`, async () => {
    const { display, seen, entered, release } = suspendedDisplay()
    await using app = mirror(display)
    app.push(start())
    const signal = await entered
    app.push(frame(0, 'unread'))
    const drain = errno === Errno.EACCES ? app.io.drainMirror() : undefined
    const error = new VfsErrnoError(errno)
    try {
      app.remote.end(error)
      await app.ended
      expect(signal.aborted).toBe(true)
      expect(app.errors).toEqual([error])
      if (drain) expect(app.io.closeImmediate()).toBe(drain)
      expect(await app.signal.ready).toBe(ShellReadiness.Ended)
    } finally {
      release()
    }
    await (drain ?? app.io.closeImmediate())
    expect(seen).toHaveLength(1)
    expect(app.errors).toHaveLength(1)
    expect(app.completions).toBe(0)
    if (drain) expect(app.remote.closes).toBe(0)
  })
}

test('a revoke alongside a fulfilled read prevents a stale parser from opening', async () => {
  const seen: TerminalFrame[] = []
  await using app = mirror({ frame: (item) => void seen.push(item) })
  const error = new VfsErrnoError(Errno.EACCES)
  app.push(start())
  app.remote.end(error)
  await app.ended
  await app.io.closeImmediate()
  expect(app.errors).toEqual([error])
  expect(app.completions).toBe(0)
  expect(seen).toBeEmpty()
})

test('a revoke alongside the first acknowledgement prevents a stale ready notification', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await using app = mirror({
    frame() {
      entered.resolve()
      return release.promise
    },
  })
  app.push(start())
  await entered.promise
  release.resolve()
  const error = new VfsErrnoError(Errno.EACCES)
  app.remote.end(error)
  await app.ended
  expect(app.errors).toEqual([error])
  expect(app.changes).toEqual([ShellReadiness.Starting])
  expect(await app.signal.ready).toBe(ShellReadiness.Ended)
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
