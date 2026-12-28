import { expect, test } from 'bun:test'
import { ShellReadiness } from '../../src/session/shell-startup'
import { mirrorDisplay, TEXT_FORMAT } from './fixtures/terminal-display'
import { changed, encode, follower, geometry, reply } from './fixtures/terminal-view'

test('the primary grant stays mounted and announces both sides of a gap through Session', async () => {
  const { session, view, presence, opened } = await follower()
  const remote = view.terminal('login')
  const signals: AbortSignal[] = []
  const resize = Promise.withResolvers<void>()
  const done = Promise.withResolvers<void>()
  session.output = mirrorDisplay((frame, signal) => {
    signals.push(signal)
    if (frame.cols === geometry.cols) return
    resize.resolve()
    return done.promise
  })
  view.publish({ console: remote.id, extras: [] })
  view.grant(remote)
  presence.follow()
  await opened
  try {
    const first = session.console
    remote.push()
    expect(await first.ready).toBe(ShellReadiness.Ready)
    const restarting = changed(session, () => session.console.readiness === ShellReadiness.Starting)
    remote.frame({
      ...geometry,
      at: 125,
      generation: 3,
      isCut: false,
      isCurrent: false,
      state: encode('new screen'),
      format: TEXT_FORMAT,
      bytes: encode('x'),
    })
    await restarting
    const accepted = changed(session, () => session.console.readiness === ShellReadiness.Ready)
    remote.frame({
      ...geometry,
      cols: 112,
      at: 126,
      generation: 4,
      isCut: false,
      isCurrent: true,
      bytes: new Uint8Array(),
    })
    await resize.promise
    expect(session.console).toBe(first)
    expect(signals[0]!.aborted).toBe(true)
    expect(signals[1]).toBe(signals[2]!)
    await session.writeInput(encode('held'))
    await session.writeReply(reply)
    expect(remote.writes).toBeEmpty()
    done.resolve()
    await accepted
    await session.writeInput(encode('current'))
    expect(remote.writes).toEqual([encode('current')])
    expect(remote.closes).toBe(0)
  } finally {
    done.resolve()
    await session.close()
  }
})

test('a grant replaced inside a parser abort cannot acquire the primary until its write drains', async () => {
  const { session, view, presence, opened } = await follower()
  const old = view.terminal('login')
  const fresh = view.terminal(old.id)
  const writing = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  session.output = mirrorDisplay((_, signal) => {
    signal.addEventListener('abort', () => view.grant(fresh), { once: true })
    writing.resolve()
    return finish.promise
  })
  view.publish({ console: old.id, extras: [] })
  view.grant(old)
  presence.follow()
  await opened
  try {
    old.push()
    await writing.promise
    const first = session.console
    view.grant(view.terminal(old.id, 'read only', true))
    expect(first.readiness).toBe(ShellReadiness.Ended)
    expect(fresh.output.locked).toBe(false)
    const attached = changed(session, () => session.attached)
    finish.resolve()
    await attached
    expect(session.console).not.toBe(first)
    expect(session.console.readiness).toBe(ShellReadiness.Starting)
    fresh.push()
    expect(await session.console.ready).toBe(ShellReadiness.Ready)
    expect(old.closes).toBe(1)
  } finally {
    finish.resolve()
    await session.close()
  }
})

test('an extra granted during parser abort survives the refresh that withdrew its predecessor', async () => {
  const { session, view, presence, opened } = await follower()
  const old = view.terminal('window')
  const fresh = view.terminal(old.id)
  const writing = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const display = mirrorDisplay((_, signal) => {
    signal.addEventListener('abort', () => view.grant(fresh), { once: true })
    writing.resolve()
    return finish.promise
  })
  view.publish({ console: null, extras: [old.id] })
  view.grant(old)
  presence.follow()
  await opened
  try {
    const first = session.mirrors!.extras[0]!
    const port = first.open(geometry, display, () => {})!
    old.push()
    await writing.promise
    view.grant(view.terminal(old.id, 'read only', true))
    expect(port.io.readiness).toBe(ShellReadiness.Ended)
    const replacement = session.mirrors?.extras[0]
    expect(replacement).toBeDefined()
    expect(replacement).not.toBe(first)
    const next = replacement!.open(geometry, mirrorDisplay(), () => {})!
    fresh.push()
    expect(await next.io.ready).toBe(ShellReadiness.Ready)
    finish.resolve()
    await port.close()
    expect(session.mirrors?.extras[0]).toBe(replacement)
    await next.io.send(encode('new'))
    expect(fresh.writes).toEqual([encode('new')])
    expect(fresh.closes).toBe(0)
  } finally {
    finish.resolve()
    await session.close()
  }
})
