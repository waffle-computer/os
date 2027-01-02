import { VfsErrorCode } from '@waffle-os/runtime'
import { expect, test } from 'bun:test'
import { Phase } from '../../src/session/state'
import { fixture, joining, RELOAD } from './fixture'
import { useDesktop } from './fixtures/desktop-boot'
import { changed, encode, follower, reply, View } from './fixtures/terminal-view'
import { mirrorDisplay } from './fixtures/terminal-display'

async function paused() {
  const app = await follower()
  const { session, presence, opened, view } = app
  const end = Promise.withResolvers<void>()
  const start = Promise.withResolvers<void>()
  const terminal = view.terminal('c')
  session.output = mirrorDisplay(async () => {
    start.resolve()
    await end.promise
  })
  view.publish({ console: 'c', extras: [] })
  view.grant(terminal)
  presence.follow()
  await opened
  terminal.push()
  await start.promise
  return { ...app, terminal, resume: end.resolve }
}

test('a promotion waits for the last replay and a reply-free parser reset before local reads', async () => {
  const { session, presence, resume, terminal, boots, presenceControl } = await paused()
  const resetting = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  let calls = 0
  session.onBeforeLocalConsole = async () => {
    calls++
    await session.writeReply(reply)
    resetting.resolve()
    await finish.promise
  }
  const ready = changed(session, () => session.state.phase === Phase.Ready)
  presence.rejoin()
  expect(session.mirrors).toBeUndefined()
  await Promise.resolve()
  expect(calls).toBe(0)
  resume()
  await resetting.promise
  expect(terminal.closes).toBe(1)
  expect(boots).toHaveLength(0)
  finish.resolve()
  await ready
  expect(boots[0]!.consoleHandle.writes).toEqual([])
  expect(boots[0]!.options).not.toHaveProperty('graphics')
  expect(boots[0]!.extraHandles).toBeEmpty()
  expect(terminal.writes).toEqual([])
  await session.close()
  presenceControl.autoStart = true
  await session.open()
  expect(calls).toBe(1)
  await session.close()
})

test('a Desktop follower routes the console to a window and opens Wayland only on promotion', async () => {
  const { session, presence, opened, view, boots, listeners } = await follower()
  useDesktop(session)
  const terminal = view.terminal('console')
  view.publish({ console: terminal.id, extras: [] })
  view.grant(terminal)
  presence.follow()
  await opened
  expect(session.mirrors?.console).toBeUndefined()
  expect(session.mirrors?.extras.map((offer) => offer.id)).toEqual([terminal.id])
  await expect(session.openWayland()).rejects.toThrow('unavailable')
  expect(listeners).toBeEmpty()

  const ready = changed(session, () => session.state.phase === Phase.Ready)
  presence.rejoin()
  await ready
  expect(terminal.closes).toBe(1)
  expect(session.mirrors).toBeUndefined()
  expect(session.firstShell).toBeDefined()
  expect(boots[0]?.options?.graphics).toBeDefined()
  expect(listeners.map((listener) => listener.name)).toEqual(['wayland-0', 'waffle-host.sock'])
  await session.close()
})

test('a promotion cancelled inside the reset hook never creates a local console', async () => {
  const { session, presence, resume, view, boots } = await paused()
  const resetting = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  session.onBeforeLocalConsole = () => {
    resetting.resolve()
    return release.promise
  }
  presence.rejoin()
  resume()
  await resetting.promise
  const next = view.terminal('c')
  view.grant(next)
  const rebound = changed(session, () => Boolean(session.mirrors?.console))
  presence.follow()
  expect(next.output.locked).toBe(false)
  release.resolve()
  await rebound
  expect(boots).toHaveLength(0)
  expect(session.state.phase).toBe(Phase.Following)
  await session.close()
})

test('a reset hook failure follows the existing startup failure path', async () => {
  const { session, presence, resume, events, boots } = await paused()
  session.onBeforeLocalConsole = () => Promise.reject(new Error('parser unavailable'))
  const failed = changed(session, () => session.state.phase === Phase.Failed)
  presence.rejoin()
  resume()
  await failed
  expect(session.state.message).toContain('parser unavailable')
  expect(events.filter((step) => step === 'dispose')).toHaveLength(1)
  expect(boots).toHaveLength(0)
  await session.close()
})

test('a yielding local startup finishes disposal before the new mirror takes the reader', async () => {
  const app = fixture()
  const { session, fs, runtime } = app
  const { presence, opened } = await joining(app)
  const view = new View()
  const remote = view.terminal('c')
  view.publish({ console: 'c', extras: [] })
  view.grant(remote)
  const held = Promise.withResolvers<void>()
  const disposing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const starting = Promise.withResolvers<void>()
  fs.ready = () => {
    starting.resolve()
    return held.promise
  }
  runtime.dispose = () => {
    disposing.resolve()
    return release.promise
  }
  session.output = mirrorDisplay()
  presence.start()
  await starting.promise
  presence.view = view
  presence.follow()
  await opened
  held.reject(new Error('another tab leads'))
  await disposing.promise
  expect(remote.output.locked).toBe(false)
  const attached = changed(session, () => session.attached)
  release.resolve()
  await attached
  expect(remote.output.locked).toBe(true)
  await session.close()
})

test('an outdated follower joins in-flight output before reloading and never saves', async () => {
  const { session, presence, resume, platform, events, terminal } = await paused()
  const reload = Promise.withResolvers<void>()
  platform.site.reload = () => {
    events.push(RELOAD)
    reload.resolve()
    return new Promise<never>(() => {})
  }
  presence.end(Object.assign(new Error('cleared'), { code: VfsErrorCode.OwnerLost }))
  expect(session.mirrors).toBeUndefined()
  await session.writeInput(encode('discard'))
  await presence.leaveCalled
  expect(events).not.toContain(RELOAD)
  resume()
  await reload.promise
  expect(terminal.writes).toEqual([])
  expect(terminal.closes).toBe(1)
  expect(events).toEqual([RELOAD])
  await session.close()
})

test('following and closing need not wait for a storage grant after cancellation', async () => {
  const { session, platform, presence, opened, view, options } = await follower()
  const waiting = Promise.withResolvers<void>()
  const grant = Promise.withResolvers<() => void>()
  const released = Promise.withResolvers<void>()
  platform.site.acquire = () => {
    waiting.resolve()
    return grant.promise
  }
  session.output = mirrorDisplay()
  presence.start()
  await waiting.promise
  const remote = view.terminal('c')
  view.publish({ console: 'c', extras: [] })
  view.grant(remote)
  const attached = changed(session, () => session.attached)
  presence.follow()
  await opened
  await attached
  expect(remote.output.locked).toBe(true)
  await session.close()
  grant.resolve(released.resolve)
  await released.promise
  expect(options).toHaveLength(0)
  expect(session.state.phase).toBe(Phase.Closed)
})
