import { expect, test } from 'bun:test'
import { OwnerLossReason, VfsError, VfsErrorCode, type OwnerLoss } from '@waffle-os/runtime'
import { PresenceRole, PresenceWait } from '@waffle-os/runtime/workspaces'
import { siteData, StorageRepair } from '../../src/session/site-data'
import { Phase, Remedy, type State } from '../../src/session/state'
import {
  ERASE_STORAGE,
  type FakePresence,
  fixture,
  joining,
  RELOAD,
  REPAIR,
  SYSTEM_RUNS,
} from './fixture'
import { Site } from './site'

type Harness = ReturnType<typeof fixture>

const OPFS_VFS = 'waffle-vfs-opfs'
const CLEARED = "The browser's data for this site was cleared."
const CANNOT_OPEN = "The browser can't open its storage for this site."
const GONE = 'OPFS volume waffle-disks-1/waffle-os was removed'
const RELOAD_ADVICE = 'Reload the page to open the workspace again.'

/** What the runtime's presence ends with in a page from before a clear. */
const outdated = () => Object.assign(new Error(RELOAD_ADVICE), { code: VfsErrorCode.OwnerLost })
const broken = () =>
  new VfsError(VfsErrorCode.StorageRestartRequired, OPFS_VFS, 'OPFS could not be opened', {
    detail: {
      name: 'InvalidStateError',
      message: 'the state had changed',
      file: 'waffle-disks',
    },
  })

function lose(harness: Harness, loss: OwnerLoss): void {
  harness.fs.ownershipLost = true
  harness.fs.onOwnershipLost!(loss)
}

function reached(harness: Harness, phase: Phase): Promise<State> {
  const result = Promise.withResolvers<State>()
  harness.session.onChange = (state) => {
    if (!state.closing && state.phase === phase) result.resolve(state)
  }
  return result.promise
}

/** Everything the session still has queued ran. */
const idle = () => new Promise((resolve) => setTimeout(resolve, 0))

/** Waits for what the session does after a few turns. */
async function until(done: () => boolean): Promise<void> {
  for (let turn = 0; turn < 100 && !done(); turn++) await idle()
  expect(done()).toBe(true)
}

const count = ({ events }: Harness, event: string) => events.filter((seen) => seen === event).length

/** A session whose running system lost its storage. */
async function lost(reason: OwnerLossReason = OwnerLossReason.StorageLost): Promise<Harness> {
  const harness = fixture()
  await harness.session.open()
  const failed = reached(harness, Phase.Failed)
  lose(harness, { reason, message: GONE })
  await failed
  return harness
}

/** A session that found storage the browser broke, twice in a row. */
async function foundBroken(): Promise<Harness> {
  const harness = fixture()
  harness.fs.ready = async () => {
    throw broken()
  }
  await harness.session.open()
  return harness
}

test('a running system that loses its storage says so, and that unsaved files went too', async () => {
  const { session } = await lost()
  expect(session.state).toEqual({
    phase: Phase.Failed,
    message: `${CLEARED} The files in Waffle OS are gone, including any that were not saved yet.`,
    code: VfsErrorCode.OwnerLost,
    detail: GONE,
    remedy: Remedy.StartFresh,
  })
})

test('only a system that ran is announced, until its runtime is gone', async () => {
  const harness = fixture()
  const { events, platform, session } = harness
  const ended = 'system ended'
  platform.site.acquire = async () => () => void events.push(ended)
  await session.open()
  expect([count(harness, SYSTEM_RUNS), count(harness, ended)]).toEqual([1, 0])
  await session.close()
  expect(count(harness, ended)).toBe(1)
  expect(events.indexOf(ended)).toBeGreaterThan(events.indexOf('dispose'))
  expect(count(await foundBroken(), SYSTEM_RUNS)).toBe(0)
})

test('a fresh start shows progress at once and reloads once, however often it is pressed', async () => {
  const harness = await lost()
  const { session } = harness
  void session.startFresh()
  expect(session.state.phase).toBe(Phase.Booting)
  expect(session.state.message).toBeTruthy()
  void session.startFresh()
  void session.startFresh()
  await idle()
  void session.startFresh()
  await idle()
  expect(count(harness, RELOAD)).toBe(1)
  // The kernel let go of the lost storage, so there is nothing to repair and nothing to delete.
  expect(count(harness, REPAIR)).toBe(0)
  expect(harness.boots).toHaveLength(1)
})

for (const start of ['open', 'startFresh'] as const) {
  test(`a listener that starts again while ${start} reloads the page asks for no second reload`, async () => {
    const harness = await lost()
    const { session } = harness
    let again = 0
    session.onChange = ({ phase }) => {
      if (phase !== Phase.Booting) return
      again++
      void session.open()
      void session.startFresh()
    }
    void session[start]()
    await idle()
    expect(again).toBe(1)
    expect(count(harness, RELOAD)).toBe(1)
  })
}

test('a reload that does not happen offers the fresh start again, with the reason', async () => {
  const harness = await lost()
  const { session, platform } = harness
  const before = session.state
  const { reload } = platform.site
  platform.site.reload = () => Promise.reject(new Error('The page did not reload.'))
  await session.startFresh()
  expect(session.state).toEqual({ ...before, detail: 'The page did not reload.' })

  platform.site.reload = reload
  void session.startFresh()
  await idle()
  expect(count(harness, RELOAD)).toBe(1)
})

test('a working probe after two failures reloads the page', async () => {
  const harness = await foundBroken()
  const { session } = harness
  expect(session.state).toEqual({
    phase: Phase.Failed,
    message: CANNOT_OPEN,
    code: VfsErrorCode.StorageRestartRequired,
    detail: 'InvalidStateError: the state had changed',
    remedy: Remedy.StartFresh,
  })
  void session.startFresh()
  void session.startFresh()
  expect(session.state.phase).toBe(Phase.Booting)
  await idle()
  expect(harness.events.filter((event) => event === REPAIR || event === RELOAD)).toEqual([
    REPAIR,
    RELOAD,
  ])
})

test('a file another page saved survives when the runtime wrongly reports broken storage', async () => {
  const site = new Site()
  site.failure = undefined
  site.directories.add('waffle-disks-other')
  siteData(site.host).systemRuns()

  const harness = fixture()
  harness.platform.site = siteData(site.host)
  harness.fs.ready = async () => {
    throw broken()
  }
  await harness.session.open()
  expect(harness.session.state.remedy).toBe(Remedy.StartFresh)
  void harness.session.startFresh()
  await until(() => site.reloads === 1)
  expect(site.requests).toEqual([])
  expect(Array.from(site.directories)).toEqual(['waffle-disks-other'])
})

test('broken storage met by one start only is not cleared, and the page reloads', async () => {
  const harness = fixture()
  harness.fs.ready = async () => {
    throw broken()
  }
  // No second start follows a runtime that did not stop.
  harness.runtime.dispose = () => Promise.reject(new Error('the storage worker did not stop'))
  await harness.session.open()
  expect(harness.options).toHaveLength(1)
  void harness.session.startFresh()
  await idle()
  expect([count(harness, REPAIR), count(harness, RELOAD)]).toEqual([0, 1])
})

test('broken storage that another tab repaired only reloads', async () => {
  const harness = await foundBroken()
  harness.platform.site.repairStorage = async () => StorageRepair.Working
  void harness.session.startFresh()
  await idle()
  expect(count(harness, RELOAD)).toBe(1)
})

/** A session that found broken storage whose files only the user may delete. */
async function foundFiles(): Promise<Harness> {
  const harness = await foundBroken()
  harness.platform.site.repairStorage = async () => StorageRepair.HoldsFiles
  await harness.session.startFresh()
  return harness
}

test('broken storage that may have files is left alone until the user erases it', async () => {
  const harness = await foundFiles()
  const { session } = harness
  expect(session.state).toEqual({
    phase: Phase.Failed,
    message:
      "The browser can't open its storage for this site. Files may still be there, and may come " +
      'back after you restart the browser. Erasing deletes them for good.',
    code: VfsErrorCode.StorageRestartRequired,
    remedy: Remedy.EraseStorage,
  })
  // The harmless start does nothing here, so it cannot be taken for the other one.
  await session.startFresh()
  expect([count(harness, ERASE_STORAGE), count(harness, RELOAD)]).toEqual([0, 0])

  void session.eraseStorage()
  expect(session.state.phase).toBe(Phase.Booting)
  expect(session.state.message).toBeTruthy()
  void session.eraseStorage()
  await idle()
  void session.eraseStorage()
  await idle()
  expect([count(harness, ERASE_STORAGE), count(harness, RELOAD)]).toEqual([1, 1])
})

test('Retry on storage that may have files starts normally and erases nothing', async () => {
  const harness = await foundFiles()
  const starts = harness.options.length
  await harness.session.open()
  expect(harness.options.length).toBeGreaterThan(starts)
  expect(count(harness, ERASE_STORAGE)).toBe(0)
})

for (const repair of [StorageRepair.Running, StorageRepair.Working] as const) {
  test(`storage found ${repair} when the user erases it is only opened in a new page`, async () => {
    const harness = await foundFiles()
    harness.platform.site.eraseStorage = async () => repair
    void harness.session.eraseStorage()
    await until(() => count(harness, RELOAD) === 1)
    expect(harness.session.state.phase).toBe(Phase.Booting)
  })
}

test('files that could not be erased keep the button, with the advice to clear by hand', async () => {
  const harness = await foundFiles()
  const { session, platform } = harness
  const { eraseStorage } = platform.site
  platform.site.eraseStorage = () => Promise.reject(new Error('No header (status 404).'))
  await session.eraseStorage()
  expect(session.state).toMatchObject({
    phase: Phase.Failed,
    code: VfsErrorCode.StorageRestartRequired,
    detail: 'No header (status 404).',
    remedy: Remedy.EraseStorage,
  })
  expect(session.state.message).toContain('Files may still be there')
  expect(session.state.message).toContain("in the browser's settings")
  expect(count(harness, RELOAD)).toBe(0)

  platform.site.eraseStorage = eraseStorage
  void session.eraseStorage()
  await idle()
  expect([count(harness, ERASE_STORAGE), count(harness, RELOAD)]).toEqual([1, 1])
})

test('nothing is erased where the session did not offer it', async () => {
  const running = fixture()
  await running.session.open()
  for (const harness of [running, await lost(), await foundBroken()]) {
    const { state } = harness.session
    await harness.session.eraseStorage()
    expect(harness.session.state).toBe(state)
    expect([count(harness, ERASE_STORAGE), count(harness, RELOAD)]).toEqual([0, 0])
  }
})

test('a failed check offers another try without claiming that files were lost', async () => {
  const harness = await foundBroken()
  const { session, platform } = harness
  const { repairStorage } = platform.site
  platform.site.repairStorage = () => Promise.reject(new Error('No header (status 404).'))
  await session.startFresh()
  expect(session.state).toMatchObject({
    phase: Phase.Failed,
    code: VfsErrorCode.StorageRestartRequired,
    detail: 'No header (status 404).',
    remedy: Remedy.StartFresh,
  })
  expect(session.state.message).toStartWith(CANNOT_OPEN)
  expect(session.state.message).toContain('Files may still be there')
  expect(count(harness, RELOAD)).toBe(0)

  // The next press tries the whole repair again.
  platform.site.repairStorage = repairStorage
  void session.startFresh()
  await idle()
  expect([count(harness, REPAIR), count(harness, RELOAD)]).toEqual([1, 1])
})

test('a fresh start is refused for every other failure', async () => {
  for (const code of [
    VfsErrorCode.CorruptDisk,
    VfsErrorCode.IoError,
    VfsErrorCode.StorageUnavailable,
    VfsErrorCode.WorkspaceBusy,
  ]) {
    const harness = fixture()
    harness.fs.ready = async () => {
      throw new VfsError(code, OPFS_VFS, 'refused')
    }
    await harness.session.open()
    const { state } = harness.session
    expect(state.remedy).not.toBe(Remedy.StartFresh)
    await harness.session.startFresh()
    expect(harness.session.state).toBe(state)
    expect([count(harness, REPAIR), count(harness, RELOAD)]).toEqual([0, 0])
  }
})

test('closing during a fresh start closes the session', async () => {
  const harness = await foundBroken()
  harness.platform.site.repairStorage = () => new Promise(() => {})
  void harness.session.startFresh()
  await idle()
  await harness.session.close()
  expect(harness.session.state.phase).toBe(Phase.Closed)
  expect(count(harness, RELOAD)).toBe(0)
})

async function following(harness: Harness) {
  const { opened, presence } = await joining(harness)
  presence.follow()
  await opened
  return presence
}

test('a page that was closed before the clear says so when it is started, and loads a new page', async () => {
  const harness = fixture()
  const { joinWorkspace } = harness.platform
  // The runtime remembers that this page is outdated and ends its presence while it is made.
  harness.platform.joinWorkspace = (workspace, options) => {
    const presence = joinWorkspace(workspace, options) as FakePresence
    presence.state = { role: PresenceRole.Ended, error: outdated() }
    return presence
  }
  harness.presenceControl.autoStart = false
  const failed = reached(harness, Phase.Failed)
  void harness.session.open()
  expect(await failed).toMatchObject({ message: CLEARED, remedy: Remedy.StartFresh })
  await idle()
  void harness.session.startFresh()
  await idle()
  expect(count(harness, RELOAD)).toBe(1)
})

test('a follower whose leader lost the storage reloads by itself to follow the next one', async () => {
  const harness = fixture()
  const presence = await following(harness)
  const loading = reached(harness, Phase.Booting)
  presence.end(outdated())
  expect((await loading).message).toStartWith(CLEARED)
  await idle()
  expect(count(harness, RELOAD)).toBe(1)
  expect(count(harness, REPAIR)).toBe(0)
})

test('a follower that cannot reload offers the fresh start', async () => {
  const harness = fixture()
  harness.platform.site.reload = () => Promise.reject(new Error('The page did not reload.'))
  const presence = await following(harness)
  const failed = reached(harness, Phase.Failed)
  presence.end(outdated())
  expect(await failed).toMatchObject({
    message: CLEARED,
    detail: 'The page did not reload.',
    remedy: Remedy.StartFresh,
  })
})

test('a page that learns while it waits to start that it is outdated offers the fresh start', async () => {
  const harness = fixture()
  harness.presenceControl.autoStart = false
  const opened = harness.session.open()
  await idle()
  const presence = harness.presences.at(-1)!
  presence.set({ role: PresenceRole.Joining, wait: PresenceWait.OldPage })
  presence.end(outdated())
  await opened
  expect(harness.session.state).toMatchObject({
    phase: Phase.Failed,
    message: CLEARED,
    remedy: Remedy.StartFresh,
  })
  expect(count(harness, RELOAD)).toBe(0)
})

test('a running page that another page tells of the clear closes and offers the fresh start', async () => {
  const harness = fixture()
  await harness.session.open()
  const failed = reached(harness, Phase.Failed)
  harness.presences[0]!.end(outdated())
  expect(await failed).toMatchObject({ remedy: Remedy.StartFresh, detail: RELOAD_ADVICE })
  expect(harness.events).toContain('dispose')
  expect(harness.events).not.toContain('flush')
})

// In Chromium a page from before a clear that nobody told of it loses its kernel Worker at startup,
// each time it tries. The files may be fine, so it is a fault, but only a new page gets past it.
/** How a start ends in a Chromium page from before a clear that nobody told it of. */
function loseEveryStart(harness: Harness): void {
  harness.fs.ready = async () => {
    lose(harness, { reason: OwnerLossReason.Fault, message: 'The kernel Worker exited' })
    throw new Error('The kernel Worker exited')
  }
}

test('a page that ran a system before loads again by itself when its next start cannot work', async () => {
  const harness = fixture()
  await harness.session.open()
  await harness.session.close()
  loseEveryStart(harness)
  void harness.session.open()
  await until(() => count(harness, RELOAD) === 1)
  expect(harness.session.state.phase).toBe(Phase.Booting)
  await idle()
  expect(count(harness, RELOAD)).toBe(1)
  expect(harness.options).toHaveLength(2)
})

test('a follower whose own start cannot work loads again by itself', async () => {
  const harness = fixture()
  const presence = await following(harness)
  loseEveryStart(harness)
  presence.rejoin()
  await until(() => count(harness, RELOAD) === 1)
  expect(harness.session.state.phase).toBe(Phase.Booting)
})

test('a kernel Worker lost before the system ran makes Retry load a new page', async () => {
  const harness = fixture()
  loseEveryStart(harness)
  const failed = reached(harness, Phase.Failed)
  await harness.session.open()
  expect(await failed).toMatchObject({ remedy: Remedy.Retry })
  void harness.session.open()
  expect(harness.session.state.phase).toBe(Phase.Booting)
  await idle()
  expect(count(harness, RELOAD)).toBe(1)
  expect(harness.options).toHaveLength(1)
})

test('a session closed while its storage went can be opened again, in a new page', async () => {
  const harness = fixture()
  await harness.session.open()
  const closing = harness.session.close()
  lose(harness, { reason: OwnerLossReason.StorageLost, message: GONE })
  await closing
  expect(harness.session.state.phase).toBe(Phase.Closed)
  void harness.session.open()
  await idle()
  expect(count(harness, RELOAD)).toBe(1)
  expect(harness.options).toHaveLength(1)
})
