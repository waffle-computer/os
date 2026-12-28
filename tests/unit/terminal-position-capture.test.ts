import { shareTerminal, type TerminalCheckpointProvider } from '@waffle-os/runtime/workspaces'
import { expect, test } from 'bun:test'
import { LINE_EDITOR_READS, ShellReadiness } from '../../src/session/shell-startup'
import {
  CAPTURE_DEFERRED,
  INITIAL_GRID,
  type LocalDisplay,
} from '../../src/session/terminal-display'
import { TerminalIo } from '../../src/session/terminal-io'
import { createMockBootedTerminal } from './fixture'

const FORMAT = 'test state'
const encode = (text: string) => new TextEncoder().encode(text)
const state = encode('saved')
const capture = (
  provider: TerminalCheckpointProvider,
  signal = new AbortController().signal,
  maxBytes = state.length,
) => provider.capture({ signal, maxBytes })

function local(display: LocalDisplay, io = new TerminalIo()) {
  const source = createMockBootedTerminal('/dev/pts/2', 1)
  const checkpoint = io.checkpoint(FORMAT)
  const { local: tty } = shareTerminal(source.terminal, { checkpoint })
  io.output = display
  io.attach(tty)
  return { io, tty, source, checkpoint, [Symbol.asyncDispose]: () => io.closeAndDrain() }
}

test('idle capture includes the first effective resize and every same-offset size', async () => {
  const events: number[] = []
  await using app = local({
    write() {},
    applySize: ({ cols }) => void events.push(cols),
    serialize: ({ cols }) => {
      events.push(cols)
      return state
    },
  })
  expect(await capture(app.checkpoint)).toEqual({ ...INITIAL_GRID, at: 0, generation: 1, state })
  app.io.resize(90, 30)
  app.io.resize(80, 24)
  expect(await capture(app.checkpoint)).toEqual({ ...INITIAL_GRID, at: 0, generation: 3, state })
  expect(events).toEqual([80, 90, 80, 80])
})

test('capture waits for parse acknowledgement and all due resizes, independently of more bytes', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const events: string[] = []
  const prompt = encode(LINE_EDITOR_READS)
  await using app = local({
    write() {
      entered.resolve()
      return release.promise.then(() => void events.push('written'))
    },
    applySize: ({ cols }) => void events.push(String(cols)),
    serialize() {
      events.push('capture')
      return state
    },
  })
  try {
    app.source.pushOutput(prompt)
    await entered.promise
    app.io.resize(95, 35)
    const saved = capture(app.checkpoint)
    app.io.resize(93, 33)
    expect(events).toBeEmpty()
    expect(app.io.readiness).toBe(ShellReadiness.Starting)
    release.resolve()
    expect(await saved).toEqual({ cols: 93, rows: 33, at: prompt.length, generation: 3, state })
    expect(events).toEqual(['written', '95', '93', 'capture'])
    expect(await app.io.ready).toBe(ShellReadiness.Ready)
  } finally {
    release.resolve()
  }
})

test('a size received ahead of a local read splits bytes at the exact raw offset', async () => {
  const events: (Uint8Array | number)[] = []
  const end = Promise.withResolvers<void>()
  const bytes = encode('₤\x1b[2J')
  await using app = local({
    write(part) {
      events.push(part)
      if (part.at(-1) === bytes.at(-1)) end.resolve()
    },
    applySize: ({ cols }) => void events.push(cols),
    serialize: () => state,
  })
  app.tty.onSize!({ at: 1, generation: 2, cols: 91, rows: 30 })
  app.tty.onSize!({ at: 4, generation: 3, cols: 92, rows: 31 })
  app.source.pushOutput(bytes)
  await end.promise
  expect(await capture(app.checkpoint)).toMatchObject({ at: bytes.length, generation: 3, cols: 92 })
  expect(events).toEqual([bytes.slice(0, 1), 91, bytes.slice(1, 4), 92, bytes.slice(4)])
  expect(app.io.geometry).toEqual(INITIAL_GRID)
  expect(app.source.resizes).toEqual([INITIAL_GRID])
})

test('undefined declines immediately while null retries the same request after progress', async () => {
  const deferred = Promise.withResolvers<void>()
  let attempts = 0
  let parsed = false
  await using app = local({
    write() {
      parsed = true
    },
    applySize() {},
    serialize() {
      attempts++
      if (attempts === 1) return undefined
      if (parsed) return state
      deferred.resolve()
      return null
    },
  })
  expect(await capture(app.checkpoint)).toBeUndefined()
  const second = capture(app.checkpoint)
  await deferred.promise
  app.source.pushOutput(encode('x'))
  expect(await second).toMatchObject({ at: 1, state })
  expect(attempts).toBe(3)
})

test('deferral yields to more output, abort cancels a retry, and oversize never truncates', async () => {
  let attempts = 0
  let parsed = 0
  const deferred = Promise.withResolvers<void>()
  const retry = Promise.withResolvers<void>()
  await using app = local({
    write(bytes) {
      parsed += bytes.length
    },
    applySize() {},
    serialize() {
      attempts++
      if (parsed) return state
      if (attempts === 1) deferred.resolve()
      else retry.resolve()
      return CAPTURE_DEFERRED
    },
  })
  const abort = new AbortController()
  const first = capture(app.checkpoint, abort.signal)
  await deferred.promise
  abort.abort()
  expect(await first).toBeUndefined()
  const second = capture(app.checkpoint)
  await retry.promise
  app.source.pushOutput(encode('£'))
  expect(await second).toMatchObject({ at: 2, state })
  expect(attempts).toBe(3)
  expect(await capture(app.checkpoint, undefined, state.length - 1)).toBeUndefined()
  expect(await capture(app.checkpoint)).toMatchObject({ at: 2, state })
})

test('a retired provider and a replaced display cannot checkpoint another parser', async () => {
  const display: LocalDisplay = { write() {}, applySize() {}, serialize: () => state }
  await using first = local(display)
  expect(await capture(first.checkpoint)).toBeDefined()
  await first.io.closeAndDrain()
  expect(first.tty.onSize).toBeUndefined()
  await using next = local(display, first.io)
  expect(await capture(first.checkpoint)).toBeUndefined()
  expect(await capture(next.checkpoint)).toBeDefined()
  next.io.output = undefined
  next.io.output = display
  expect(await capture(next.checkpoint)).toBeUndefined()
})

test('immediate close fences queued sizes and output from the next display', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await using app = local({
    write() {
      entered.resolve()
      return release.promise
    },
    applySize() {},
    serialize: () => state,
  })
  const { io, source } = app
  const seen: (number | Uint8Array)[] = []
  source.pushOutput(encode('first'))
  await entered.promise
  io.resize(91, 34)
  source.pushOutput(encode('old'))
  const closing = io.closeImmediate()
  io.output = {
    write: (bytes) => void seen.push(bytes),
    applySize: ({ cols }) => void seen.push(cols),
    serialize: () => state,
  }
  release.resolve()
  await closing
  expect(seen).toBeEmpty()
  const next = createMockBootedTerminal('/dev/pts/3', 2)
  io.attach(shareTerminal(next.terminal).local)
  next.pushOutput(encode(LINE_EDITOR_READS))
  expect(await io.ready).toBe(ShellReadiness.Ready)
  expect(seen).toEqual([91, encode(LINE_EDITOR_READS)])
})

test('immediate close joins an existing drain without dropping its final output', async () => {
  const source = createMockBootedTerminal('/dev/pts/2', 1)
  const drain = source.terminal.closeAndDrain.bind(source.terminal)
  const final = encode('final-drain')
  source.terminal.closeAndDrain = async () => {
    source.pushOutput(final)
    await drain()
  }
  const io = new TerminalIo()
  const seen: Uint8Array[] = []
  io.output = { write: (bytes) => void seen.push(bytes) }
  io.attach(shareTerminal(source.terminal).local)
  const closing = io.closeAndDrain()
  const joined = io.closeImmediate()
  await closing
  expect(joined).toBe(closing)
  expect(source.drained).toBe(true)
  expect(seen).toEqual([final])
})

test('a failed parser declines the pending capture and never observes a prompt', async () => {
  const started = Promise.withResolvers<void>()
  const write = Promise.withResolvers<void>()
  const error = new Error('parse failed')
  const failed = Promise.withResolvers<unknown>()
  await using app = local({
    write() {
      started.resolve()
      return write.promise
    },
    applySize() {},
    serialize: () => state,
  })
  app.io.onError = failed.resolve
  app.source.pushOutput(encode(LINE_EDITOR_READS))
  await started.promise
  const saved = capture(app.checkpoint)
  write.reject(error)
  expect(await saved).toBeUndefined()
  expect(await failed.promise).toBe(error)
  expect(await app.io.ready).toBe(ShellReadiness.Ended)
})

test('stream failure ends a shell even when its first resize awaits the choice of PTY', async () => {
  const holding = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const failed = Promise.withResolvers<unknown>()
  const error = new Error('terminal lost')
  const io = new TerminalIo({ cols: 92, rows: 32 })
  await using app = local(
    {
      write() {},
      applySize() {
        holding.resolve()
        return release.promise
      },
      serialize: () => state,
    },
    io,
  )
  io.onError = failed.resolve
  try {
    await holding.promise
    app.source.failOutput(error)
    expect(await failed.promise).toBe(error)
    expect(await io.ready).toBe(ShellReadiness.Ended)
    expect(await capture(app.checkpoint)).toBeUndefined()
  } finally {
    release.resolve()
  }
})

test('teardown during synchronous serialization discards the state and releases the reader', async () => {
  const io = new TerminalIo()
  await using app = local(
    {
      write() {},
      applySize() {},
      serialize() {
        void io.closeImmediate()
        return state
      },
    },
    io,
  )
  expect(await capture(app.checkpoint)).toBeUndefined()
  await io.closeImmediate()
  expect(io.attached).toBe(false)
  expect(app.tty.onSize).toBeUndefined()
})

test('a serializer error rejects the request without stopping output', async () => {
  let available = false
  await using app = local({
    write() {
      available = true
    },
    applySize() {},
    serialize() {
      if (!available) throw new Error('encoding failed')
      return state
    },
  })
  await expect(Promise.resolve(capture(app.checkpoint))).rejects.toThrow('encoding failed')
  const prompt = encode(LINE_EDITOR_READS)
  app.source.pushOutput(prompt)
  expect(await app.io.ready).toBe(ShellReadiness.Ready)
  expect(await capture(app.checkpoint)).toMatchObject({ at: prompt.length, state })
})
