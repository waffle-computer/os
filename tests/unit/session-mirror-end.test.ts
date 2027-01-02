import { expect, test } from 'bun:test'
import { ShellReadiness } from '../../src/session/shell-startup'
import { mirrorDisplay } from './fixtures/terminal-display'
import { changed, encode, follower, geometry } from './fixtures/terminal-view'

test('list removal ends input but retains the console through its last acknowledged frame', async () => {
  const { session, view, presence, opened } = await follower()
  const remote = view.terminal('login')
  const bytes = encode('one')
  const last = encode('two')
  const final = Promise.withResolvers<AbortSignal>()
  const finish = Promise.withResolvers<void>()
  const accepted: Uint8Array[] = []
  session.output = mirrorDisplay(async (frame, signal) => {
    if (frame.isCurrent) {
      final.resolve(signal)
      await finish.promise
    }
    if (!signal.aborted) accepted.push(frame.bytes)
  })
  view.publish({ console: remote.id, extras: [] })
  view.grant(remote)
  presence.follow()
  await opened
  try {
    const first = session.console
    remote.frame({ ...geometry, at: 0, generation: 1, isCut: true, isCurrent: false, bytes })
    remote.frame({
      ...geometry,
      cols: 112,
      at: bytes.length,
      generation: 2,
      isCut: false,
      isCurrent: true,
      bytes: last,
    })
    remote.end()
    view.grant()
    view.publish({ console: null, extras: [] })
    expect(first.readiness).toBe(ShellReadiness.Ended)
    expect(session.mirrors?.console).toBe(first)
    const signal = await final.promise
    expect(signal.aborted).toBe(false)
    expect(accepted).toEqual([bytes])
    expect(session.mirrors?.console).toBe(first)
    session.resize(132, 33)
    await session.writeInput(encode('late'))
    expect(remote.resizes).toHaveLength(1)
    expect(remote.writes).toBeEmpty()
    const gone = changed(session, () => !session.mirrors)
    finish.resolve()
    await gone
    expect(accepted).toEqual([bytes, last])
    expect(remote.closes).toBe(0)
  } finally {
    finish.resolve()
    await session.close()
  }
})

test('an extra stays mounted while its last write drains and drops input immediately', async () => {
  const { session, view, presence, opened } = await follower()
  const remote = view.terminal('window')
  const writing = Promise.withResolvers<AbortSignal>()
  const finish = Promise.withResolvers<void>()
  const last = encode('last')
  const display = mirrorDisplay((frame, signal) => {
    if (frame.isCut) return
    writing.resolve(signal)
    return finish.promise
  })
  view.publish({ console: null, extras: [remote.id] })
  view.grant(remote)
  presence.follow()
  await opened
  try {
    const offer = session.mirrors!.extras[0]!
    const changes: string[] = []
    const port = offer.open(geometry, display, () => changes.push(port.io.readiness))!
    remote.push()
    await port.io.ready
    remote.push(last)
    const signal = await writing.promise
    remote.end()
    view.grant()
    expect(changes.at(-1)).toBe(ShellReadiness.Ended)
    expect(session.mirrors?.extras[0]).toBe(offer)
    expect(signal.aborted).toBe(false)
    await port.io.send(encode('late'))
    expect(remote.writes).toBeEmpty()
    const gone = changed(session, () => !session.mirrors)
    finish.resolve()
    await gone
    await port.close()
    expect(remote.closes).toBe(0)
  } finally {
    finish.resolve()
    await session.close()
  }
})

test('a replacement announced during drain interrupts the old reader and owns a new port', async () => {
  const { session, view, presence, opened } = await follower()
  const old = view.terminal('window')
  const fresh = view.terminal(old.id)
  const first = Promise.withResolvers<AbortSignal>()
  const display = mirrorDisplay((_, signal) => first.resolve(signal))
  view.publish({ console: null, extras: [old.id] })
  view.grant(old)
  presence.follow()
  await opened
  try {
    const offer = session.mirrors!.extras[0]!
    const port = offer.open(geometry, display, () => {
      if (port.io.readiness === ShellReadiness.Ended) view.grant(fresh)
    })!
    old.push()
    await port.io.ready
    const parser = await first.promise
    // The old reader has no EOF. The replacement must be able to overtake it.
    view.grant()
    expect(parser.aborted).toBe(true)
    const next = session.mirrors!.extras[0]!
    expect(next).not.toBe(offer)
    const live = next.open(geometry, mirrorDisplay(), () => {})!
    await port.close()
    expect(old.closes).toBe(1)
    expect(live.io.readiness).toBe(ShellReadiness.Starting)
    await live.io.send(encode('early'))
    fresh.push()
    await live.io.ready
    await port.io.send(encode('late'))
    await live.io.send(encode('accepted'))
    expect(old.writes).toBeEmpty()
    expect(fresh.writes).toEqual([encode('accepted')])
  } finally {
    await session.close()
  }
})

test('explicit disconnect can end a removed console with no pending final answer', async () => {
  const { session, view, presence, opened } = await follower()
  const remote = view.terminal('login')
  session.output = mirrorDisplay()
  view.publish({ console: remote.id, extras: [] })
  view.grant(remote)
  presence.follow()
  await opened
  try {
    const first = session.console
    view.grant()
    expect(await first.ready).toBe(ShellReadiness.Ended)
    expect(session.mirrors?.console).toBe(first)
    await session.close()
    expect(session.mirrors).toBeUndefined()
    expect(remote.closes).toBe(1)
  } finally {
    await session.close()
  }
})

test('a failed final read removes a suspended display and reports the actual error', async () => {
  const { session, view, presence, opened } = await follower()
  const remote = view.terminal('login')
  const writing = Promise.withResolvers<AbortSignal>()
  const release = Promise.withResolvers<void>()
  const errors: unknown[] = []
  session.onOutputError = (error) => errors.push(error)
  session.output = mirrorDisplay((_, signal) => {
    writing.resolve(signal)
    return release.promise
  })
  view.publish({ console: remote.id, extras: [] })
  view.grant(remote)
  presence.follow()
  await opened
  try {
    remote.push()
    const parser = await writing.promise
    view.grant()
    const gone = changed(session, () => !session.mirrors)
    const error = new Error('final read failed')
    remote.end(error)
    await gone
    expect(parser.aborted).toBe(true)
    expect(errors).toEqual([error])
    expect(remote.closes).toBe(0)
  } finally {
    release.resolve()
    await session.close()
  }
})
