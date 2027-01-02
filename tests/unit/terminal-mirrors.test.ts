import { Errno, PresenceWait, VfsErrnoError } from '@waffle-os/runtime/workspaces'
import { expect, test } from 'bun:test'
import { ShellReadiness } from '../../src/session/shell-startup'
import { Phase } from '../../src/session/state'
import { INPUT_CAPACITY } from '../../src/session/terminal-io'
import { MirrorConsumer, type Line } from './fixtures/mirror-consumer'
import {
  changed,
  encode,
  follower,
  geometry,
  type Remote,
  replay,
  reply,
  View,
} from './fixtures/terminal-view'
import { mirrorDisplay, TEXT_FORMAT } from './fixtures/terminal-display'

const ids = { console: 'z', extras: ['b', 'a'] }
const interrupt = encode('\x03')
const idle = () => new Promise<void>((resolve) => setImmediate(resolve))

test('metadata intersects writable grants in publication order and waits for a console sink', async () => {
  const { session, presence, view, opened, boots } = await follower()
  const a = view.terminal('a', 'Console')
  const b = view.terminal('b', '<strong>')
  const z = view.terminal('z', 'Terminal 1')
  const hidden = view.terminal('elsewhere')
  view.grant(a, hidden, z, b)
  presence.follow(PresenceWait.Leader)
  await opened
  view.publish(ids)
  presence.follow(PresenceWait.OtherVersion)
  expect(session.mirrors).toBeUndefined()
  await session.writeInput(encode('lost'))
  view.publish(null)
  presence.follow()
  for (const invalid of [
    false,
    { console: 'a', extras: ['a'] },
    { console: null, extras: ['a', 'a'] },
    { console: 1, extras: [] },
    { console: 'a', extras: [false] },
  ]) {
    view.publish(invalid)
    expect(session.mirrors).toBeUndefined()
  }
  const update = changed(session, () => Boolean(session.mirrors))
  view.publish(ids)
  await update
  const offers = session.mirrors!.extras
  expect(offers.map((o) => o.title)).toEqual(['<strong>', 'Console'])
  expect(session.attached).toBe(false)
  expect(z.output.locked).toBe(false)
  session.output = mirrorDisplay()
  expect(session.mirrors?.console).toBe(session.console)
  expect(session.attached).toBe(true)
  expect(z.output.locked).toBe(true)
  expect(hidden.output.locked).toBe(false)
  expect(z.writes).toEqual([])
  const removed = changed(session, () => !session.attached)
  view.regrant(a, view.terminal('b', 'readonly', true))
  await removed
  expect(session.attached).toBe(false)
  expect(session.mirrors?.extras).toHaveLength(1)
  expect(session.mirrors?.extras[0]).toBe(offers[1])
  expect(offers[0]!.open(geometry, mirrorDisplay(), () => {})).toBeNull()
  expect(session.state.phase).toBe(Phase.Following)
  expect(boots).toHaveLength(0)
  await session.close()
  expect(hidden.closes).toBe(0)
  expect(view.disconnects).toBe(0)
})

test('both targets decline all early input and every reply, then accept Ctrl+C once after replay', async () => {
  const { session, presence, view, opened } = await follower()
  const z = view.terminal('z')
  const a = view.terminal('a')
  const release = Promise.withResolvers<void>()
  const shown = Promise.withResolvers<void>()
  const delivered: Uint8Array[] = []
  const output = mirrorDisplay(async ({ bytes }) => {
    delivered.push(bytes)
    if (delivered.length === 2) shown.resolve()
    await release.promise
  })
  session.output = output
  view.publish(ids)
  presence.follow()
  await opened
  view.grant(z, a)
  const console = session.mirrors!.console!
  const offer = session.mirrors!.extras[0]!
  const port = offer.open(geometry, output, () => {})!
  expect(offer.open(geometry, output, () => {})).toBeNull()
  expect(a.resizes).toEqual([geometry])
  z.push()
  a.push()
  await shown.promise
  for (const bytes of [encode('paste'), encode('\x1b[A'), interrupt]) {
    await Promise.all([session.writeInput(bytes), port.io.send(bytes)])
  }
  await Promise.all([session.writeReply(reply), port.io.reply(reply)])
  expect(z.writes).toEqual([])
  expect(a.writes).toEqual([])
  expect(console.readiness).toBe(ShellReadiness.Starting)
  expect(port.io.readiness).toBe(ShellReadiness.Starting)
  release.resolve()
  expect(await console.ready).toBe(ShellReadiness.Ready)
  expect(await port.io.ready).toBe(ShellReadiness.Ready)
  z.push(replay)
  a.push(encode('\x1b[6n'))
  await Promise.all([session.writeInput(interrupt), port.io.send(interrupt)])
  await Promise.all([session.writeReply(reply), port.io.reply(reply)])
  expect(z.writes).toEqual([interrupt])
  expect(a.writes).toEqual([interrupt])
  expect(delivered).toEqual([replay, replay, replay, encode('\x1b[6n')])
  expect(session.mirrors?.console).toBe(console)
  await session.close()
  expect(console.readiness).toBe(ShellReadiness.Ended)
  expect([z.closes, a.closes]).toEqual([1, 1])
})

test('revoke during replay fences delayed output and a same-ID regrant needs a new reset', async () => {
  const { session, presence, view, opened } = await follower()
  const old = view.terminal('z')
  const oldExtra = view.terminal('a')
  const held = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const output: Uint8Array[] = []
  const resets: AbortSignal[] = []
  const display = mirrorDisplay(async ({ isCut, bytes }, signal) => {
    if (isCut) resets.push(signal)
    output.push(bytes)
    if (output.length === 2) started.resolve()
    await held.promise
  })
  session.output = display
  const errors: unknown[] = []
  session.onOutputError = (error) => errors.push(error)
  view.publish(ids)
  view.grant(old, oldExtra)
  presence.follow()
  await opened
  const first = session.mirrors!
  const port = first.extras[0]!.open(geometry, display, () => {})!
  old.push()
  oldExtra.push()
  await started.promise
  old.push(encode('stale console'))
  oldExtra.push(encode('stale extra'))
  const removed = changed(session, () => !session.mirrors)
  view.regrant()
  expect(first.console!.readiness).toBe(ShellReadiness.Ended)
  expect(port.io.readiness).toBe(ShellReadiness.Ended)
  expect(await first.console!.ready).toBe(ShellReadiness.Ended)
  expect(await port.io.ready).toBe(ShellReadiness.Ended)
  await removed
  expect(session.mirrors).toBeUndefined()
  expect(resets.map((signal) => signal.aborted)).toEqual([true, true])
  const fresh = view.terminal('z')
  const extra = view.terminal('a')
  view.grant(extra, fresh)
  expect(session.attached).toBe(false)
  expect(fresh.output.locked).toBe(false)
  const next = session.mirrors!.extras[0]!
  expect(next).not.toBe(first.extras[0])
  const live = next.open(geometry, mirrorDisplay(), () => {})!
  expect(live.io.readiness).toBe(ShellReadiness.Starting)
  first.extras[0]!.close()
  await Promise.all([
    session.writeInput(interrupt),
    port.io.send(interrupt),
    live.io.send(interrupt),
  ])
  expect(extra.writes).toEqual([])
  const rebound = changed(session, () => session.attached)
  held.resolve()
  await rebound
  expect(session.console).not.toBe(first.console!)
  expect(session.console.readiness).toBe(ShellReadiness.Starting)
  fresh.push(new Uint8Array())
  extra.push()
  await Promise.all([session.console.ready, live.io.ready])
  await session.writeInput(interrupt)
  expect(fresh.writes).toEqual([interrupt])
  expect(old.writes).toEqual([])
  expect(oldExtra.writes).toEqual([])
  expect([old.closes, oldExtra.closes]).toEqual([0, 0])
  expect(errors).toEqual([])
  expect(output).toEqual([replay, replay, new Uint8Array()])
  expect(resets.map((signal) => signal.aborted)).toEqual([true, true, false])
  await session.close()
})

async function oneExtra() {
  const { session, presence, view, opened } = await follower()
  const a = view.terminal('a')
  view.publish(ids)
  view.grant(a)
  presence.follow()
  await opened
  return { session, presence, view, a }
}

function finalDisplay(remote: Remote, tail: string) {
  const marker = encode(tail)
  const pending = encode('previous write')
  const seen: Uint8Array[] = []
  const waiting = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let parser!: AbortSignal
  let blocked = false
  const display = mirrorDisplay(async ({ bytes, isCut }, signal) => {
    if (isCut) parser = signal
    if (blocked) {
      waiting.resolve()
      await release.promise
    }
    signal.throwIfAborted()
    seen.push(bytes)
  })
  return {
    display,
    block() {
      blocked = true
      remote.push(pending)
      return waiting.promise
    },
    finish() {
      remote.push(marker)
      remote.close()
    },
    release: release.resolve,
    verify() {
      expect(seen).toEqual(blocked ? [replay, pending, marker] : [replay, marker])
      expect(parser.aborted).toBe(true)
      expect(remote.writes).toBeEmpty()
      expect(remote.closes).toBe(1)
    },
  }
}

test.each([false, true])(
  'console and extra drain exactly once on same-turn close (blocked display = %p)',
  async (blocked) => {
    const { session, view, presence, opened } = await follower()
    const z = view.terminal('z')
    const a = view.terminal('a')
    const primary = finalDisplay(z, 'last console line')
    const extra = finalDisplay(a, 'last extra line')
    session.output = primary.display
    view.publish(ids)
    view.grant(z, a)
    presence.follow()
    await opened
    try {
      const mirrors = session.mirrors!
      const port = mirrors.extras[0]!.open(geometry, extra.display, () => {})!
      z.push()
      a.push()
      expect(await session.console.ready).toBe(ShellReadiness.Ready)
      expect(await port.io.ready).toBe(ShellReadiness.Ready)
      if (blocked) await Promise.all([primary.block(), extra.block()])
      const gone = changed(session, () => !session.mirrors)
      primary.finish()
      extra.finish()
      expect(view.terminals).toBeEmpty()
      expect(session.mirrors).toBe(mirrors)
      expect(session.console.readiness).toBe(ShellReadiness.Ended)
      expect(port.io.readiness).toBe(ShellReadiness.Ended)
      port.io.resize(105, 30)
      await Promise.all([
        session.writeInput(interrupt),
        port.io.send(interrupt),
        port.io.reply(reply),
      ])
      primary.release()
      extra.release()
      await gone
      primary.verify()
      extra.verify()
      expect(a.resizes).toEqual([geometry])
    } finally {
      primary.release()
      extra.release()
      await session.close()
    }
  },
)

test('a dismissed offer stays closed across regrant until its ID leaves the publication', async () => {
  const { session, view, a } = await oneExtra()
  const offer = session.mirrors!.extras[0]!
  offer.close()
  expect(session.mirrors).toBeUndefined()
  expect(offer.open(geometry, mirrorDisplay(), () => {})).toBeNull()
  const second = view.terminal('a')
  view.grant(second)
  expect(session.mirrors).toBeUndefined()
  await idle()
  expect([a.closes, second.closes]).toEqual([1, 1])
  view.publish({ console: null, extras: [] })
  view.publish(ids)
  const third = view.terminal('a')
  view.grant(third)
  const fresh = session.mirrors!.extras[0]!
  expect(fresh).not.toBe(offer)
  const port = fresh.open(geometry, mirrorDisplay(), () => {})!
  const closed = port.close()
  fresh.close()
  await Promise.all([closed, port.close()])
  expect(third.closes).toBe(1)
  await session.close()
})

test('a leader change during a blocked write drops its tail, clears only owned listeners and keeps the new offer', async () => {
  const { session, view, a, presence } = await oneExtra()
  const stale = view.onTerminalsChange!
  const replacement = () => {}
  view.onStateChange = replacement
  const port = session.mirrors!.extras[0]!.open(geometry, mirrorDisplay(), () => {})!
  a.push()
  await port.io.ready
  const bytes = new Uint8Array(INPUT_CAPACITY).fill(17)
  const sending = port.io.send(bytes)
  await a.blocked.promise
  await expect(port.io.send(interrupt)).rejects.toThrow('Input queue full')
  const other = new View()
  other.publish(ids)
  const b = other.terminal('a')
  other.grant(b)
  a.end(new VfsErrnoError(Errno.EPIPE))
  presence.view = other
  presence.follow()
  expect(port.io.readiness).toBe(ShellReadiness.Ended)
  const next = session.mirrors!.extras[0]!.open(geometry, mirrorDisplay(), () => {})!
  stale([])
  await sending
  expect(view.onStateChange).toBe(replacement)
  expect(view.onTerminalsChange).toBeUndefined()
  expect(a.writes.map((item) => item.length)).toEqual([16 * 1024])
  expect(b.writes).toEqual([])
  b.push()
  await next.io.ready
  const full = next.io.send(bytes.subarray(0, 16387))
  await b.blocked.promise
  b.acknowledge()
  await full
  expect(b.writes.map((item) => item.length)).toEqual([16384, 3])
  await session.close()
  expect(a.closes).toBe(1)
  expect(b.closes).toBe(1)
})

test('lost readers remove only the affected copies and never run the local shell exit policy', async () => {
  const { session, presence, view, opened } = await follower()
  const errors: unknown[] = []
  let exits = 0
  session.onOutputError = (error) => errors.push(error)
  session.onPrimaryExited = () => exits++
  session.output = mirrorDisplay()
  const a = view.terminal('a')
  const z = view.terminal('z')
  view.publish(ids)
  view.grant(a, z)
  presence.follow()
  await opened
  const port = session.mirrors!.extras[0]!.open(geometry, mirrorDisplay(), () => {})!
  a.push()
  await port.io.ready
  const first = changed(session, () => !session.attached)
  const error = new Error('reset failed')
  z.end(error)
  await first
  expect(errors).toEqual([error])
  await port.io.send(interrupt)
  expect(a.writes).toEqual([interrupt])
  const last = changed(session, () => !session.mirrors)
  a.end()
  view.grant()
  await last
  expect(errors).toEqual([error])
  expect(exits).toBe(0)
  expect(session.state.phase).toBe(Phase.Following)
  await session.close()
  expect([a.closes, z.closes]).toEqual([0, 1])
})

test('a headless consumer remount keeps open decoders, reconciles while detached and ignores old actions', async () => {
  const { session, view, a } = await oneExtra()
  const page = new MirrorConsumer(session)
  const mark = encode('€')
  let oldType: ((bytes: Uint8Array) => void) | undefined
  page.mount(([first]) => {
    oldType = first?.type
  })
  a.push(mark.subarray(0, 1))
  await idle()
  page.mount()
  const b = view.terminal('b')
  view.grant(a, b)
  a.push(mark.subarray(1))
  b.push(encode('second'))
  await idle()
  const texts: string[] = []
  page.mount((lines) => {
    texts.push(...lines.map((line) => line.text))
    lines.find((line) => line.title === 'a')?.type(interrupt)
  })
  oldType!(interrupt)
  await idle()
  expect(texts).toEqual(['€', 'second'])
  expect(a.writes).toEqual([interrupt])
  expect(page.opens).toBe(2)
  page.mount()
  await session.close()
})

test('a headless consumer restores a state and invalidates old actions on a same-port cut', async () => {
  const { session, a } = await oneExtra()
  const page = new MirrorConsumer(session)
  let current!: Line
  page.mount(([line]) => {
    if (line) current = line
  })
  try {
    const mark = encode('€')
    const start = { ...geometry, at: 8, generation: 2, isCut: false, format: TEXT_FORMAT } as const
    a.frame({ ...start, state: mark.subarray(0, 1), bytes: mark.subarray(1), isCurrent: true })
    await idle()
    expect(current).toMatchObject({ text: '€', ready: true })
    const old = current
    // A guest's RIS is data for this text viewer, never a transport restart.
    a.push(encode('\x1bc'))
    await idle()
    expect(current).toMatchObject({ text: '€\x1bc', ready: true })
    old.type(encode('same'))
    await idle()
    expect(a.writes).toEqual([encode('same')])
    const gap = { ...geometry, at: 300, generation: 7, isCut: true, isCurrent: false } as const
    a.frame({ ...gap, bytes: encode('reset') })
    await idle()
    expect(current).toMatchObject({ text: 'reset', ready: false })
    const pending = current
    pending.type(interrupt)
    a.frame({
      ...geometry,
      at: 305,
      cols: 99,
      generation: 8,
      isCut: false,
      bytes: new Uint8Array(),
      isCurrent: true,
    })
    await idle()
    expect(current).toMatchObject({ text: 'reset', ready: true })
    old.type(interrupt)
    pending.type(interrupt)
    current.type(encode('fresh'))
    await idle()
    expect(a.writes).toEqual([encode('same'), encode('fresh')])
    expect(page.opens).toBe(1)
    expect(a.closes).toBe(0)
  } finally {
    await session.close()
  }
})
