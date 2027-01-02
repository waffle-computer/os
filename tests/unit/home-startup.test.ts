import { WORKSPACE } from '../../src/session/storage'
import { expect, test } from 'bun:test'
import { RuntimeStartupStage, VfsError, VfsErrorCode } from '@waffle-os/runtime'
import { bootImage } from '../../src/session/boot'
import { Phase } from '../../src/session/state'
import { fixture, joining } from './fixture'
import { dualFamilyImage } from './fixtures/payloads'
import { ControlledOwner } from './fixtures/runtime-owner'
import { changed, View } from './fixtures/terminal-view'
import { mirrorDisplay } from './fixtures/terminal-display'

// Observe the per-attempt decision after storage opens, even on a disk with no selected profile.
function startup() {
  const eligible: boolean[] = []
  const app = fixture(undefined, async (runtime, image, signal, options) => {
    try {
      return await bootImage(runtime, image, signal, options)
    } finally {
      eligible.push(options.mayInitializeHome())
    }
  })
  return { ...app, eligible }
}

type Startup = ReturnType<typeof startup>

function refuseOnce({ fs }: Startup, code: VfsErrorCode) {
  const ready = fs.ready
  fs.ready = async () => {
    fs.ready = ready
    throw new VfsError(code, 'waffle-vfs-opfs', 'Opening refused')
  }
}

test('only the initial open can seed, even across reset and a later explicit boot', async () => {
  const { session, eligible } = startup()
  await session.open()
  await session.resetHome()
  expect(session.state.message).toBe('Home reset.')
  await session.close()
  await session.open()
  expect(session.state.phase).toBe(Phase.Ready)
  expect(eligible).toEqual([true, false, false])
  await session.close()
})

test('a successful corrupt erase gives the replacement its own first open', async () => {
  const app = startup()
  refuseOnce(app, VfsErrorCode.CorruptDisk)
  await app.session.open()
  expect(app.session.state.code).toBe(VfsErrorCode.CorruptDisk)
  await app.session.eraseWorkspace()
  expect(app.events).toContain(`erase ${WORKSPACE}`)
  expect(app.session.state.phase).toBe(Phase.Ready)
  expect(app.eligible).toEqual([true, true])
  await app.session.close()
})

test('a page that joins an empty workspace can initialize it', async () => {
  const app = startup()
  const { opened, presence } = await joining(app)
  presence.start()
  await opened
  expect(app.eligible).toEqual([true])
  await app.session.close()
})

test('a follower taking over for the first time cannot seed', async () => {
  const app = startup()
  const { opened, presence } = await joining(app)
  presence.follow()
  await opened
  const ready = Promise.withResolvers<void>()
  app.session.onChange = (state) => {
    if (state.phase === Phase.Ready) ready.resolve()
  }
  presence.rejoin()
  await ready.promise
  expect(app.eligible).toEqual([false])
  await app.session.close()
})

for (const stage of [RuntimeStartupStage.LockWaiting, RuntimeStartupStage.StorageHandoff]) {
  test(`a ${stage} notification during startup rules out initial settings`, async () => {
    const { fs, session, eligible, options } = startup()
    const ready = fs.ready
    fs.ready = async () => {
      const observe = options[0]!.onStartupStage!
      observe(stage)
      observe(RuntimeStartupStage.StorageReady)
      return ready()
    }
    await session.open()
    expect(session.state.phase).toBe(Phase.Ready)
    expect(eligible).toEqual([false])
    await session.close()
  })
}

test('automatic retry does not inherit initial home permission', async () => {
  const app = startup()
  refuseOnce(app, VfsErrorCode.StorageHandoffTimeout)
  await app.session.open()
  expect(app.session.state.phase).toBe(Phase.Ready)
  expect(app.eligible).toEqual([true, false])
  await app.session.close()
})

test('an abandoned or explicitly retried start no longer qualifies', async () => {
  const app = startup()
  app.presenceControl.abandonStarts = 1
  refuseOnce(app, VfsErrorCode.IoError)
  await app.session.open()
  expect(app.session.state.phase).toBe(Phase.Ready)
  expect(app.eligible).toEqual([true, false])
  await app.session.close()

  const retry = startup()
  refuseOnce(retry, VfsErrorCode.IoError)
  await retry.session.open()
  expect(retry.session.state.phase).toBe(Phase.Failed)
  await retry.session.open()
  expect(retry.session.state.phase).toBe(Phase.Ready)
  expect(retry.eligible).toEqual([true, false])
  await retry.session.close()
})

test('waiting for a previous runtime to retire rules out first-home settings', async () => {
  const app = startup()
  const { session, platform, claim, factory, eligible } = app
  const { presence, opened } = await joining(app)
  const owner = new ControlledOwner()
  claim(owner)
  presence.waitForRetirement(platform.runtimeAvailability)
  expect(factory.calls).toBe(0)
  owner.release()
  await opened
  expect(session.state.phase).toBe(Phase.Ready)
  expect(eligible).toEqual([false])
  await session.close()
})

test('a mirrored console becomes a leader without inheriting first-home settings or download handlers', async () => {
  const app = startup()
  app.platform.image = dualFamilyImage({ id: 'a' }).image
  const { session, pendingCalls, lazyCalls, eligible } = app
  const { presence, opened } = await joining(app)
  const view = new View()
  const remote = view.terminal('console')
  view.publish({ console: remote.id, extras: [] })
  view.grant(remote)
  presence.view = view
  session.output = mirrorDisplay()
  presence.follow()
  await opened
  expect(session.mirrors?.console).toBeDefined()
  expect(pendingCalls).toBeEmpty()
  expect(lazyCalls).toBeEmpty()
  const promoted = changed(session, () => session.state.phase === Phase.Ready)
  presence.rejoin()
  await promoted
  expect(remote.closes).toBe(1)
  expect(eligible).toEqual([false])
  expect(pendingCalls.map((call) => call.disposed)).toEqual([false])
  expect(lazyCalls.map((call) => call.disposed)).toEqual([false])
  await session.close()
  expect(pendingCalls.map((call) => call.disposed)).toEqual([true])
  expect(lazyCalls.map((call) => call.disposed)).toEqual([true])
})
