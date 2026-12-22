import { afterEach, expect, test } from 'bun:test'
import {
  Errno,
  OwnerLossReason,
  RuntimeStartupStage,
  VfsErrnoError,
  VfsError,
  VfsErrorCode,
  type RuntimeFilesystem,
} from '@waffle-os/runtime'
import { PresenceRole, PresenceWait } from '@waffle-os/runtime/workspaces'
import {
  CONTROL,
  CURRENT,
  imagePath,
  IMAGES,
  LEGACY_DIRECTORIES,
  LEGACY_TREES,
  Link,
  Mode,
  SBIN,
  STAMP,
  TREES,
} from '../../src/session/catalog'
import { decode, digest, encode, names, rooted, stat, write } from '../../src/session/disk'
import { FailedLoad } from '../../src/session/load'
import { ResetOutcomeKind, type ResetOutcome } from '../../src/session/session'
import { HaltReason, Phase, Remedy, Wait, type State } from '../../src/session/state'
import { WORKSPACE } from '../../src/session/storage'
import { loadSession } from '../../src/ui/session-start'
import { BUILD_META } from '../../scripts/preview-contract'
import { META_PREFIX, PageLoad } from '../../scripts/update-contract'
import { fixture, RELOAD, type FakePresence } from './fixture'
import { retirement, type Retirement } from './fixtures/retirement'
import { ControlledOwner } from './fixtures/runtime-owner'
import { homeDisk, mounts } from './home-disk'
import { View } from './fixtures/terminal-view'

type Harness = ReturnType<typeof fixture>

const OPFS_VFS = 'waffle-vfs-opfs'
const GEN_ID = '22222222-2222-4222-8222-222222222222'
const DEADLINE = 'Runtime disposal did not finish before the deadline'
const STOP_ERROR = 'The I/O Worker could not be stopped'
const HIDDEN_START = 'Hidden while opening'
const SUPERSEDED_LOSS = {
  reason: OwnerLossReason.Superseded,
  message: 'Another owner wrote the workspace',
} as const
const STORAGE_LOST = {
  reason: OwnerLossReason.StorageLost,
  message: 'Site data was cleared',
} as const
const BTOP_DEFAULT = { path: '.config/btop/btop.conf', text: 'theme_background = False\n' }
const HANG_CAP_MS = 10_000
const SettleState = { Settled: 'settled', Pending: 'pending' } as const
const delivered = () => new Promise<void>((resolve) => setImmediate(resolve))

const extraDisposals: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of extraDisposals.splice(0)) await dispose()
})

async function withinCap<T>(task: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Operation did not settle in time')), HANG_CAP_MS)
  })
  try {
    return await Promise.race([task, timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function seedCommittedWorkspace(
  disk: Harness['disk'],
  options: { readonly includeSbin?: boolean; readonly sbinEntry?: 'file' | 'wrong-link' } = {},
) {
  const signal = new AbortController().signal
  const binary = Uint8Array.of(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x03)
  const sha256 = await digest(binary)
  const record = {
    generation: GEN_ID,
    image: 'c'.repeat(64),
    installed: ['true'],
    files: [{ path: '/usr/bin/true', mode: Mode.Executable, bytes: binary.length, sha256 }],
    links: [{ path: '/bin/true', target: '/usr/bin/true', kind: Link.Hard }],
  }
  const trees = options.includeSbin === false ? LEGACY_TREES : TREES
  await rooted(await disk, async (root) => {
    await root.mkdir(CONTROL, { mode: Mode.Executable })
    await root.mkdir(IMAGES, { mode: Mode.Executable })
    await root.mkdir(imagePath(GEN_ID), { mode: Mode.Executable })
    for (const dir of LEGACY_DIRECTORIES) {
      await root.mkdir(`${imagePath(GEN_ID)}/${dir}`, { mode: Mode.Executable })
    }
    if (options.includeSbin !== false) {
      await root.mkdir(`${imagePath(GEN_ID)}/${SBIN}`, { mode: Mode.Executable })
    }
    await write(root, `${imagePath(GEN_ID)}/usr/bin/true`, binary, Mode.Executable, signal)
    await root.link(`${imagePath(GEN_ID)}/usr/bin/true`, `${imagePath(GEN_ID)}/bin/true`)
    await write(
      root,
      `${imagePath(GEN_ID)}/${STAMP}`,
      encode(JSON.stringify(record)),
      Mode.Data,
      signal,
    )
    await root.symlink(`images/${GEN_ID}`, CURRENT)
    for (const tree of trees) await root.symlink(`/${CURRENT}/${tree}`, tree)
    if (options.sbinEntry === 'file') await write(root, SBIN, encode('rogue'), Mode.Data, signal)
    if (options.sbinEntry === 'wrong-link') await root.symlink('/tmp', SBIN)
    await root.sync()
  })
}

async function seedHomeFiles(disk: Harness['disk'], files: Readonly<Record<string, string>>) {
  const signal = new AbortController().signal
  await rooted(await disk, async (root) => {
    await root.mkdir('home/user', { mode: Mode.Executable, recursive: true })
    for (const [rel, content] of Object.entries(files)) {
      const slash = rel.lastIndexOf('/')
      if (slash > 0) {
        await root.mkdir(`home/user/${rel.slice(0, slash)}`, {
          mode: Mode.Executable,
          recursive: true,
        })
      }
      await write(root, `home/user/${rel}`, encode(content), Mode.Data, signal)
    }
    await root.sync()
  })
}

async function joiningReset(harness: Harness) {
  harness.presenceControl.autoStart = false
  const running = harness.session.resetOfflineHome()
  for (let turn = 0; turn < 10 && !harness.presences.length; turn++) await Promise.resolve()
  return { running, presence: harness.presences.at(-1)! }
}

function assertCleanNoBoot(harness: Harness) {
  expect(harness.boots).toBeEmpty()
  expect(harness.pendingCalls).toBeEmpty()
  expect(harness.lazyCalls).toBeEmpty()
  expect(harness.hostHubs).toBeEmpty()
}

async function expectResetDone(outcome: ResetOutcome, harness: Harness) {
  expect(outcome).toEqual({
    kind: ResetOutcomeKind.Reset,
    state: { phase: Phase.Closed, synced: true },
  })
  assertCleanNoBoot(harness)
  await rooted(await harness.disk, async (root) => {
    expect(await names(root, 'home/user')).toEqual([])
  })
}

async function expectConflictHeld(outcome: ResetOutcome, harness: Harness, pathFragment: string) {
  expect(outcome.kind).toBe(ResetOutcomeKind.Failed)
  expect(outcome.state.phase).toBe(Phase.Failed)
  expect(outcome.state.resetFailed).toBe(true)
  expect(outcome.state.detail).toContain(pathFragment)
  await rooted(await harness.disk, async (root) => {
    expect(decode((await root.readFile('home/user/keep.txt')).bytes)).toBe('untouched')
  })
  await harness.session.close()
}

function expectSupersededRetry(
  outcome: ResetOutcome,
  harness: Harness,
  options: { readonly expectLeft: boolean },
) {
  expect(outcome.kind).toBe(ResetOutcomeKind.Failed)
  expect(outcome.state).toMatchObject({
    phase: Phase.Failed,
    code: VfsErrorCode.OwnerLost,
    remedy: Remedy.Retry,
  })
  expect(outcome.state.message).toContain('Retry the reset.')
  expect(harness.presences).toHaveLength(1)
  if (options.expectLeft) expect(harness.presences[0]!.left).toBe(true)
  else expect(harness.presences[0]!.state.role).toBe(PresenceRole.Ended)
  assertCleanNoBoot(harness)
}

function holdReady(harness: Harness) {
  const reached = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  harness.fs.ready = async () => {
    reached.resolve()
    await gate.promise
  }
  return { reached: reached.promise, gate }
}

test('healthy offline reset removes /home/user contents, keeps generation intact, and skips boot', async () => {
  let prepareCalls = 0
  const harness = fixture(undefined, async (...args) => {
    prepareCalls++
    throw new Error(`Unexpected prepareImage call ${args.length}`)
  })
  await seedCommittedWorkspace(harness.disk)
  await seedHomeFiles(harness.disk, { '.bashrc': 'exit 1\n', 'nested/note.txt': 'hello\n' })

  const outcome = await withinCap(harness.session.resetOfflineHome())
  await expectResetDone(outcome, harness)
  expect(prepareCalls).toBe(0)
  expect(harness.presences).toHaveLength(1)
  expect(harness.presences[0]!.left).toBe(true)

  await rooted(await harness.disk, async (root) => {
    expect(decode(await root.readlink(CURRENT))).toBe(`images/${GEN_ID}`)
    expect(await stat(root, `${imagePath(GEN_ID)}/usr/bin/true`)).toBeDefined()
  })

  // Closing an already closed offline-reset session is an idempotent no-op.
  await harness.session.close()
  expect(harness.session.state).toEqual({ phase: Phase.Closed, synced: true })
})

test('completes without hanging when presence emits Leader during fs.ready() and never re-emits it', async () => {
  const harness = fixture()
  await seedCommittedWorkspace(harness.disk)
  await seedHomeFiles(harness.disk, { 'data.txt': 'remove me' })

  const origJoin = harness.platform.joinWorkspace
  harness.platform.joinWorkspace = (workspace, opts) => {
    const presence = origJoin(workspace, opts) as FakePresence
    const origSet = presence.set.bind(presence)
    let emittedLeader = false
    presence.set = (state) => {
      // Mirror real PagePresence: once Leader is announced during startup, started() does not re-emit it.
      if (state.role === PresenceRole.Leader && emittedLeader) return
      if (state.role === PresenceRole.Leader) emittedLeader = true
      origSet(state)
    }
    return presence
  }
  const origReady = harness.fs.ready.bind(harness.fs)
  harness.fs.ready = async () => {
    harness.options.at(-1)!.onStartupStage?.(RuntimeStartupStage.LockAcquired)
    harness.presences.at(-1)!.set({ role: PresenceRole.Leader })
    await origReady()
  }

  const outcome = await withinCap(harness.session.resetOfflineHome())
  await expectResetDone(outcome, harness)
  expect(harness.presences[0]!.left).toBe(true)
})

for (const [label, endError] of [
  ['with error', new Error('Liveness Web Lock lost')],
  ['without error', undefined],
] as const) {
  test(`PresenceRole.Ended ${label} right after lead() retires runtime without wedging later calls`, async () => {
    const harness = fixture()
    await seedCommittedWorkspace(harness.disk)
    await seedHomeFiles(harness.disk, { 'keep.txt': 'until reset' })

    const origReady = harness.fs.ready.bind(harness.fs)
    let injectEnd = true
    harness.fs.ready = () => {
      const done = origReady()
      if (!injectEnd) return done
      injectEnd = false
      // Resolve `gate` before attaching `end()` so prepareOfflineReset's `await` runs first
      // (entering Phase.Resetting and queuing performOfflineReset), then `end()` runs ahead of performOfflineReset.
      const gate = Promise.withResolvers<void>()
      void done.then(() => {
        gate.resolve()
        void gate.promise.then(() => {
          expect(harness.session.state.phase).toBe(Phase.Resetting)
          harness.presences.at(-1)!.end(endError)
        })
      })
      return gate.promise
    }

    const failed = await withinCap(harness.session.resetOfflineHome())
    expect(failed.kind).toBe(ResetOutcomeKind.Failed)
    expect(failed.state.phase).toBe(Phase.Failed)
    expect(harness.events).toContain('dispose')
    expect(harness.presences[0]!.left).toBe(true)
    await rooted(await harness.disk, async (root) => {
      expect(decode((await root.readFile('home/user/keep.txt')).bytes)).toBe('until reset')
    })

    // The failed reset did not wedge Session: both a retry reset and a later open() succeed.
    const retried = await withinCap(harness.session.resetOfflineHome())
    await expectResetDone(retried, harness)

    await withinCap(harness.session.open())
    expect(harness.session.state.phase).toBe(Phase.Ready)
    await harness.session.close()
  })
}

test('PresenceRole.Ended after lead() returns while replaceOfflineHome is running settles without wedging', async () => {
  const harness = fixture()
  await seedCommittedWorkspace(harness.disk)
  await seedHomeFiles(harness.disk, { 'data.txt': 'reset me' })

  const unlinking = Promise.withResolvers<void>()
  const unlinkGate = Promise.withResolvers<void>()
  const origUnlink = harness.root.unlink
  harness.root.unlink = async (path, opts) => {
    unlinking.resolve()
    await unlinkGate.promise
    return origUnlink(path, opts)
  }

  const running = harness.session.resetOfflineHome()
  await unlinking.promise
  // lead() has already returned and Phase.Resetting is active; PresenceRole.Ended must not leak runtime.
  harness.presences[0]!.end(new Error('Liveness Web Lock lost'))
  unlinkGate.resolve()

  const outcome = await withinCap(running)
  await expectResetDone(outcome, harness)
  expect(harness.presences[0]!.left).toBe(true)

  await withinCap(harness.session.open())
  expect(harness.session.state.phase).toBe(Phase.Ready)
  await harness.session.close()
})

test('pre-/sbin workspace resets /home/user without creating or mutating /sbin', async () => {
  const harness = fixture()
  await seedCommittedWorkspace(harness.disk, { includeSbin: false })
  await seedHomeFiles(harness.disk, { 'legacy.txt': 'old' })

  const outcome = await withinCap(harness.session.resetOfflineHome())
  await expectResetDone(outcome, harness)
  await rooted(await harness.disk, async (root) => {
    expect(await stat(root, SBIN)).toBeUndefined()
  })
})

for (const [label, sbinEntry] of [
  ['regular file', 'file'],
  ['wrong-target symlink', 'wrong-link'],
] as const) {
  test(`pre-/sbin workspace rejects a rogue ${label} at /sbin`, async () => {
    const harness = fixture()
    await seedCommittedWorkspace(harness.disk, { includeSbin: false, sbinEntry })
    await seedHomeFiles(harness.disk, { 'keep.txt': 'untouched' })

    const outcome = await withinCap(harness.session.resetOfflineHome())
    await expectConflictHeld(outcome, harness, '/sbin')
  })
}

test('rejects a wrong-owner symlink at /sbin even when its target matches', async () => {
  const harness = fixture()
  await seedCommittedWorkspace(harness.disk)
  await seedHomeFiles(harness.disk, { 'keep.txt': 'untouched' })

  const origRoot = harness.fs.root.bind(harness.fs)
  harness.fs.root = async (path, opts) => {
    const root = await origRoot(path, opts)
    const origStat = root.stat.bind(root)
    root.stat = async (entry, statOpts) => {
      const info = await origStat(entry, statOpts)
      return entry === SBIN ? { ...info, uid: 1000, gid: 1000 } : info
    }
    return root
  }

  const outcome = await withinCap(harness.session.resetOfflineHome())
  await expectConflictHeld(outcome, harness, '/sbin')
})

test('interrupted first bootstrap succeeds with partial fixed trees and rejects malformed ones', async () => {
  const valid = fixture()
  await rooted(await valid.disk, async (root) => {
    await root.mkdir(CONTROL, { mode: Mode.Executable })
    await root.mkdir(IMAGES, { mode: Mode.Executable })
    await root.symlink(`/${CURRENT}/usr`, 'usr')
    await root.symlink(`/${CURRENT}/bin`, 'bin')
    await root.sync()
  })
  await seedHomeFiles(valid.disk, { 'partial.txt': 'clean me' })

  const ok = await withinCap(valid.session.resetOfflineHome())
  await expectResetDone(ok, valid)
  await rooted(await valid.disk, async (root) => {
    expect(await stat(root, SBIN)).toBeUndefined()
  })

  const broken = fixture()
  await rooted(await broken.disk, async (root) => {
    await root.mkdir(CONTROL, { mode: Mode.Executable })
    await write(root, 'usr', encode('not a symlink'), Mode.Data, new AbortController().signal)
    await root.sync()
  })
  await seedHomeFiles(broken.disk, { 'keep.txt': 'untouched' })

  const failed = await withinCap(broken.session.resetOfflineHome())
  await expectConflictHeld(failed, broken, '/usr')

  const badImages = fixture()
  await rooted(await badImages.disk, async (root) => {
    await root.mkdir(CONTROL, { mode: Mode.Executable })
    await write(root, IMAGES, encode('not a dir'), Mode.Data, new AbortController().signal)
    await root.sync()
  })
  const badImagesResult = await withinCap(badImages.session.resetOfflineHome())
  expect(badImagesResult.kind).toBe(ResetOutcomeKind.Failed)
  expect(badImagesResult.state.resetFailed).toBe(true)
  expect(badImagesResult.state.detail).toContain(IMAGES)
  await badImages.session.close()
})

function attachGuestBlankDisk(harness: Harness, diskFs: RuntimeFilesystem) {
  harness.fs.root = async (path, opts) => diskFs.root(path, opts as { symlinks: 'reject' })
  harness.fs.mkdirp = (path) => diskFs.mkdirp(path)
  harness.fs.writeFile = (path, data, opts) =>
    diskFs.writeFile(path, data, opts as { mode?: number })
}

test('blank disk reset preserves blank(root) so a subsequent fresh open still seeds First home', async () => {
  const blank = await homeDisk()
  extraDisposals.push(blank.dispose)

  const resetApp = fixture()
  attachGuestBlankDisk(resetApp, blank.fs)
  const outcome = await withinCap(resetApp.session.resetOfflineHome())
  expect(outcome).toEqual({
    kind: ResetOutcomeKind.Reset,
    state: { phase: Phase.Closed, synced: true },
  })
  await rooted(blank.fs, async (root) => {
    expect((await names(root, '.')).toSorted()).toEqual(mounts.toSorted())
    expect(await stat(root, 'home')).toBeUndefined()
    expect(await stat(root, CONTROL)).toBeUndefined()
  })

  // Open a fresh UNOPENED Session on the same blank disk with homeDefault configured.
  const bootApp = fixture({
    homeDefault: BTOP_DEFAULT,
    units: [],
    id: '0'.repeat(64),
    host: 8,
    release: 'test',
    urls: {},
    payloads: {},
  })
  // Only root/home/mounts are guest-owned; .waffle, /etc and image dirs stay root-owned as in the kernel.
  const origRoot = blank.fs.root.bind(blank.fs)
  const guestPaths = new Set(['.', 'home', 'home/user'])
  const isGuestPath = (entry: string) =>
    guestPaths.has(entry) || entry.startsWith('.home-') || entry.startsWith('home/user/')
  bootApp.fs.root = async (path, opts) => {
    const root = await origRoot(path, opts as { symlinks: 'reject' })
    const wrappedStat = root.stat.bind(root)
    root.stat = async (entry, statOpts) => {
      const name = String(entry)
      if (mounts.includes(name)) throw new VfsErrnoError(Errno.EXDEV)
      const info = await wrappedStat(entry, statOpts)
      return isGuestPath(name) ? info : { ...info, uid: 0, gid: 0 }
    }
    return root
  }
  bootApp.fs.mkdirp = (path) => blank.fs.mkdirp(path)
  bootApp.fs.writeFile = (path, data, opts) =>
    blank.fs.writeFile(path, data, opts as { mode?: number })

  await withinCap(bootApp.session.open())
  expect(bootApp.session.state.phase).toBe(Phase.Ready)
  await rooted(blank.fs, async (root) => {
    const saved = await root.readFile(`home/user/${BTOP_DEFAULT.path}`)
    expect(decode(saved.bytes)).toBe(BTOP_DEFAULT.text)
  })
  await bootApp.session.close()
})

test('pre-.waffle disk with /home/user cleans /home/user', async () => {
  const harness = fixture()
  await seedHomeFiles(harness.disk, { 'orphan.txt': 'delete me' })

  const outcome = await withinCap(harness.session.resetOfflineHome())
  await expectResetDone(outcome, harness)
  await rooted(await harness.disk, async (root) => {
    expect(await stat(root, CONTROL)).toBeUndefined()
  })
})

test('when another tab leads, offline reset skips mirroring, blocks promotion, leaves presence, and preserves Following state', async () => {
  const harness = fixture()
  const { running, presence } = await joiningReset(harness)
  const view = new View()
  const remote = view.terminal('console')
  view.publish({ console: remote.id, extras: [] })
  view.grant(remote)
  presence.view = view
  harness.session.output = () => {}

  presence.follow(PresenceWait.Leader)
  // Even if the leader leaves immediately after Follower arrives, this tab must not promote into /sbin/init.
  presence.rejoin()

  const outcome = await withinCap(running)
  expect(outcome.kind).toBe(ResetOutcomeKind.Following)
  expect(outcome.state).toMatchObject({
    phase: Phase.Following,
    wait: Wait.Leader,
  })
  expect(outcome.state.message).toContain('starting in another tab')
  expect(harness.session.mirrors).toBeUndefined()
  expect(remote.closes).toBe(0)
  expect(presence.left).toBe(true)
  expect(harness.options).toBeEmpty()
  assertCleanNoBoot(harness)
  expect(harness.session.state.phase).toBe(Phase.Closed)
})

async function boundedOfflineRetirement() {
  const h = retirement()
  await seedCommittedWorkspace(h.disk)
  await seedHomeFiles(h.disk, { 'keep.txt': 'until retry' })
  h.first.stop = () => {
    throw new Error(DEADLINE)
  }
  return h
}

async function followDuringReady(h: Retirement) {
  const origReady = h.fs.ready.bind(h.fs)
  const { reached, gate } = holdReady(h)
  const running = h.session.resetOfflineHome()
  await reached
  h.presences[0]!.follow(PresenceWait.Leader)
  gate.reject(new Error('Cancelled by leader'))
  const outcome = await withinCap(running)
  h.fs.ready = origReady
  return outcome
}

async function expectGrantReleased(h: Retirement) {
  expect(h.releases).toHaveLength(1)
  expect(h.releases[0]).toBe(h.grants[0])
  expect(await h.site.available()).toBe(true)
}

async function expectRetryUnlocked(h: Retirement, messages: readonly string[]) {
  expect(h.session.state).toMatchObject({ phase: Phase.Failed, remedy: Remedy.Retry })
  for (const text of messages) expect(h.session.state.detail).toContain(text)
  expect(h.seen.filter((state) => state.remedy === Remedy.Retry)).toHaveLength(1)
  h.presenceControl.autoStart = true
  const retried = await withinCap(h.session.resetOfflineHome())
  await expectResetDone(retried, h)
  expect(h.factory.calls).toBe(2)
}

async function expectOfflineFollowerRetained(
  h: Retirement,
  outcome: ResetOutcome,
  messages: readonly string[],
) {
  expect(outcome.kind).toBe(ResetOutcomeKind.Failed)
  expect(outcome.state).toBe(h.session.state)
  expect(outcome.state).toMatchObject({ phase: Phase.Failed, remedy: Remedy.Unavailable })
  for (const text of messages) expect(outcome.state.detail).toContain(text)
  expect(h.presences[0]!.left).toBe(true)
  expect(h.grants).toHaveLength(1)
  expect(h.releases).toHaveLength(0)
  expect(await h.site.available()).toBe(false)
  expect(h.first.stops).toBe(1)
  expect(h.factory.calls).toBe(1)
  expect(h.first.releaseSubscriptions).toBe(1)
  expect(h.seen.some((state) => state.phase === Phase.Closed && !state.closing)).toBe(false)
  assertCleanNoBoot(h)

  // Neither unavailable snapshots nor follow-up requests enable Retry while the original owner holds the page.
  h.first.unavailable(new Error(STOP_ERROR))
  await delivered()
  const unavailableState = h.session.state
  expect(unavailableState).toMatchObject({ phase: Phase.Failed, remedy: Remedy.Unavailable })
  expect(unavailableState.detail).toContain(STOP_ERROR)
  expect(await h.site.available()).toBe(false)
  const blockedReset = await withinCap(h.session.resetOfflineHome())
  expect(blockedReset).toEqual({ kind: ResetOutcomeKind.Failed, state: unavailableState })
  await withinCap(h.session.open())
  expect(h.session.state).toBe(unavailableState)
  expect(h.factory.calls).toBe(1)
  expect(h.first.stops).toBe(1)
  expect(h.presences).toHaveLength(1)
  expect(h.seen.some((state) => state.remedy === Remedy.Retry)).toBe(false)
}

test('offline follower with a retained disposal during fs.ready() fails as Unavailable until the original owner releases', async () => {
  const h = await boundedOfflineRetirement()
  const outcome = await followDuringReady(h)
  await expectOfflineFollowerRetained(h, outcome, [DEADLINE])

  // Only the original owner's release frees the grant and transitions to Remedy.Retry.
  h.first.release()
  await delivered()
  await expectGrantReleased(h)
  await expectRetryUnlocked(h, [DEADLINE, STOP_ERROR])
})

test('offline follower after a clean release during fs.ready() preserves the Following state', async () => {
  const h = retirement()
  const outcome = await followDuringReady(h)
  expect(outcome.kind).toBe(ResetOutcomeKind.Following)
  expect(outcome.state).toMatchObject({ phase: Phase.Following, wait: Wait.Leader })
  expect(h.presences[0]!.left).toBe(true)
  await expectGrantReleased(h)
  expect(h.session.state.phase).toBe(Phase.Closed)
  assertCleanNoBoot(h)
})

test('hidden-page abandoned offline start followed by another leader stays Unavailable until actual release', async () => {
  const h = await boundedOfflineRetirement()
  const { running, presence } = await joiningReset(h)
  h.presenceControl.abandonStarts = 1
  const origReady = h.fs.ready.bind(h.fs)
  h.fs.ready = async () => {
    h.fs.ready = origReady
    throw new Error(HIDDEN_START)
  }

  presence.start()
  await h.first.stopping.promise
  await delivered()
  expect(presence.state.role).toBe(PresenceRole.Joining)
  expect(await h.site.available()).toBe(false)
  presence.set({ role: PresenceRole.Starting, wait: PresenceWait.Retirement })
  expect(h.session.state).toMatchObject({ phase: Phase.Booting, wait: Wait.Retirement })

  // Another tab leads after the attempt already retired (hadRuntime is false when close() runs).
  presence.follow(PresenceWait.Leader)
  const outcome = await withinCap(running)
  await expectOfflineFollowerRetained(h, outcome, [HIDDEN_START, DEADLINE])

  // Releasing the original owner while another owner holds the page frees only the original grant.
  const replacement = new ControlledOwner()
  h.first.release()
  h.claim(replacement)
  await delivered()
  await expectGrantReleased(h)
  expect(h.session.state).toMatchObject({ phase: Phase.Failed, remedy: Remedy.Unavailable })
  expect(h.seen.some((state) => state.remedy === Remedy.Retry)).toBe(false)

  // Only once the page is actually free does the session transition to Remedy.Retry.
  replacement.release()
  await delivered()
  await expectRetryUnlocked(h, [HIDDEN_START, DEADLINE, STOP_ERROR])
})

test('Superseded during lead() (while fs.ready() is pending) leaves presence and fails with Retry without booting', async () => {
  const harness = fixture()
  const { reached, gate } = holdReady(harness)

  const running = harness.session.resetOfflineHome()
  await reached
  harness.fs.ownershipLost = true
  harness.fs.onOwnershipLost!(SUPERSEDED_LOSS)
  gate.reject(new Error('Owner superseded'))

  const outcome = await withinCap(running)
  expectSupersededRetry(outcome, harness, { expectLeft: true })
})

function supersedeOnDispose(harness: Harness) {
  const origDispose = harness.runtime.dispose
  harness.runtime.dispose = async () => {
    harness.fs.ownershipLost = true
    harness.fs.onOwnershipLost!(SUPERSEDED_LOSS)
    return origDispose()
  }
}

test('Superseded recorded during bootFailed() inside lead() ends presence and fails with Retry', async () => {
  const harness = fixture()
  harness.fs.ready = async () => {
    throw new Error('startup aborted')
  }
  supersedeOnDispose(harness)

  const outcome = await withinCap(harness.session.resetOfflineHome())
  expectSupersededRetry(outcome, harness, { expectLeft: false })
})

test('Superseded during replaceOfflineHome() leaves presence and fails with Retry without auto-booting', async () => {
  const harness = fixture()
  await seedCommittedWorkspace(harness.disk)
  await seedHomeFiles(harness.disk, { 'file.txt': 'data' })
  const seen: State[] = []
  harness.session.onChange = (state) => seen.push(state)
  const unlinking = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  harness.root.unlink = async () => {
    unlinking.resolve()
    await gate.promise
    return true
  }

  const running = harness.session.resetOfflineHome()
  await unlinking.promise
  harness.fs.ownershipLost = true
  harness.fs.onOwnershipLost!(SUPERSEDED_LOSS)
  gate.reject(new Error('superseded during unlink'))

  const outcome = await withinCap(running)
  expect(seen.some((state) => state.haltReason === HaltReason.Superseded)).toBe(false)
  expectSupersededRetry(outcome, harness, { expectLeft: true })
})

test('Superseded during letGo() disposal leaves presence and fails with Retry', async () => {
  const harness = fixture()
  await seedCommittedWorkspace(harness.disk)
  await seedHomeFiles(harness.disk, { 'file.txt': 'data' })
  supersedeOnDispose(harness)

  const outcome = await withinCap(harness.session.resetOfflineHome())
  expectSupersededRetry(outcome, harness, { expectLeft: true })
})

test('non-OPFS storage and non-directory /home/user fail closed without booting', async () => {
  const nonOpfs = fixture()
  nonOpfs.fs.vfs.storage = 'memory'
  const opfsOutcome = await withinCap(nonOpfs.session.resetOfflineHome())
  expect(opfsOutcome.kind).toBe(ResetOutcomeKind.Failed)
  expect(opfsOutcome.state.phase).toBe(Phase.Failed)
  expect(opfsOutcome.state.message).toContain('OPFS')
  expect(nonOpfs.events).toContain('dispose')
  assertCleanNoBoot(nonOpfs)

  const badHome = fixture()
  await rooted(await badHome.disk, async (root) => {
    await root.mkdir('home', { mode: Mode.Executable })
    await root.symlink('/tmp', 'home/user')
    await root.sync()
  })
  const badHomeOutcome = await withinCap(badHome.session.resetOfflineHome())
  expect(badHomeOutcome.kind).toBe(ResetOutcomeKind.Failed)
  expect(badHomeOutcome.state.resetFailed).toBe(true)
  expect(badHomeOutcome.state.detail).toContain('Expected a directory at /home/user')
  await badHome.session.close()
})

test('partial replaceOfflineHome() failure holds runtime and retrying takes the held-runtime branch', async () => {
  const harness = fixture()
  await seedCommittedWorkspace(harness.disk)
  await seedHomeFiles(harness.disk, { 'file.txt': 'data' })
  const origUnlink = harness.root.unlink
  harness.root.unlink = async () => {
    throw new Error('unlink failed')
  }

  const first = await withinCap(harness.session.resetOfflineHome())
  expect(first.kind).toBe(ResetOutcomeKind.Failed)
  expect(first.state).toMatchObject({ phase: Phase.Failed, resetFailed: true })
  expect(first.state.detail).toContain('unlink failed')
  expect(harness.presences).toHaveLength(1)
  expect(harness.presences[0]!.left).toBe(false)
  expect(harness.events).not.toContain('dispose')

  // Fix unlink and retry: reuses the held runtime without joining a second presence or opening a second runtime.
  harness.root.unlink = origUnlink
  const retry = await withinCap(harness.session.resetOfflineHome())
  await expectResetDone(retry, harness)
  expect(harness.presences).toHaveLength(1)
  expect(harness.options).toHaveLength(1)
  expect(harness.presences[0]!.left).toBe(true)
  expect(harness.events).toContain('dispose')
})

test('cross-mode resetFailed calls ignore the other mode and preserve the held recovery state', async () => {
  // Offline resetFailed must reject resetHome() cleanly without entering Resetting or crashing.
  const offline = fixture()
  await seedCommittedWorkspace(offline.disk)
  await seedHomeFiles(offline.disk, { 'file.txt': 'data' })
  const origOfflineUnlink = offline.root.unlink
  offline.root.unlink = async () => {
    throw new Error('offline unlink failed')
  }

  const offlineFail = await withinCap(offline.session.resetOfflineHome())
  expect(offlineFail.kind).toBe(ResetOutcomeKind.Failed)
  expect(offlineFail.state).toMatchObject({ phase: Phase.Failed, resetFailed: true })
  const offlineState = offline.session.state

  await withinCap(offline.session.resetHome())
  expect(offline.session.state).toBe(offlineState)
  expect(offline.presences[0]!.left).toBe(false)
  expect(offline.events).not.toContain('dispose')

  offline.root.unlink = origOfflineUnlink
  const offlineRetry = await withinCap(offline.session.resetOfflineHome())
  await expectResetDone(offlineRetry, offline)

  // Online resetFailed must reject resetOfflineHome() cleanly and keep the held runtime for resetHome().
  const online = fixture()
  await withinCap(online.session.open())
  expect(online.session.state.phase).toBe(Phase.Ready)
  const origOnlineUnlink = online.root.unlink
  online.root.unlink = async () => {
    throw new Error('online unlink failed')
  }

  await withinCap(online.session.resetHome())
  expect(online.session.state).toMatchObject({ phase: Phase.Failed, resetFailed: true })
  const onlineState = online.session.state

  const crossRetry = await withinCap(online.session.resetOfflineHome())
  expect(crossRetry).toEqual({ kind: ResetOutcomeKind.Failed, state: onlineState })
  expect(online.session.state).toBe(onlineState)
  expect(online.presences[0]!.left).toBe(false)
  expect(online.events).not.toContain('dispose')

  online.root.unlink = origOnlineUnlink
  await withinCap(online.session.resetHome())
  expect(online.session.state.phase).toBe(Phase.Ready)
  await online.session.close()
})

test('calling close() mid-retry on a held runtime waits for disposal and returns Failed', async () => {
  const harness = fixture()
  await seedCommittedWorkspace(harness.disk)
  await seedHomeFiles(harness.disk, { 'file.txt': 'data' })
  harness.root.unlink = async () => {
    throw new Error('transient unlink error')
  }

  const first = await withinCap(harness.session.resetOfflineHome())
  expect(first.state.resetFailed).toBe(true)

  const retrying = Promise.withResolvers<void>()
  const unlinkGate = Promise.withResolvers<void>()
  harness.root.unlink = async () => {
    retrying.resolve()
    await unlinkGate.promise
    return true
  }
  const disposeGate = Promise.withResolvers<void>()
  const origDispose = harness.runtime.dispose
  harness.runtime.dispose = async () => {
    await disposeGate.promise
    return origDispose()
  }

  const retryPromise = harness.session.resetOfflineHome()
  await retrying.promise
  const closing = harness.session.close()
  unlinkGate.resolve()

  // Must wait for disposal (this.closing) to finish rather than resolving prematurely.
  const midState = await Promise.race([
    retryPromise.then(() => SettleState.Settled),
    new Promise<string>((resolve) => setTimeout(() => resolve(SettleState.Pending), 0)),
  ])
  expect(midState).toBe(SettleState.Pending)

  disposeGate.resolve()
  const [outcome] = await withinCap(Promise.all([retryPromise, closing]))
  expect(outcome.kind).toBe(ResetOutcomeKind.Failed)
  expect(outcome.state.phase).toBe(Phase.Closed)
  expect(outcome.state.closing).toBeUndefined()
  expect(harness.presences[0]!.left).toBe(true)
})

test('CorruptDisk -> Remedy.EraseWorkspace -> eraseWorkspace({ boot: false }) settles at Closed without booting', async () => {
  const harness = fixture()
  harness.fs.ready = async () => {
    throw new VfsError(VfsErrorCode.CorruptDisk, OPFS_VFS, 'extent files, no meta')
  }

  const failed = await withinCap(harness.session.resetOfflineHome())
  expect(failed.kind).toBe(ResetOutcomeKind.Failed)
  expect(failed.state).toMatchObject({
    phase: Phase.Failed,
    code: VfsErrorCode.CorruptDisk,
    remedy: Remedy.EraseWorkspace,
  })

  await withinCap(harness.session.eraseWorkspace({ boot: false }))
  expect(harness.events).toContain(`erase ${WORKSPACE}`)
  expect(harness.session.state).toEqual({ phase: Phase.Closed, synced: true })
  expect(harness.presences).toHaveLength(1)
  expect(harness.presences[0]!.left).toBe(true)
  expect(harness.options).toHaveLength(1)
  assertCleanNoBoot(harness)
})

test('automatic handoff retry and Wait.* announcements work during offline reset without booting', async () => {
  const harness = fixture()
  await seedCommittedWorkspace(harness.disk)
  await seedHomeFiles(harness.disk, { 'file.txt': 'data' })
  const seenWaits: Wait[] = []
  harness.session.onChange = (state) => {
    if (state.wait) seenWaits.push(state.wait)
  }

  let failOnce = true
  const origReady = harness.fs.ready.bind(harness.fs)
  harness.fs.ready = async () => {
    const observe = harness.options.at(-1)!.onStartupStage!
    observe(RuntimeStartupStage.StorageHandoff, { file: 'meta' })
    if (failOnce) {
      failOnce = false
      throw new VfsError(VfsErrorCode.StorageHandoffTimeout, OPFS_VFS, 'handle still closing')
    }
    observe(RuntimeStartupStage.StorageReady)
    await origReady()
  }

  const outcome = await withinCap(harness.session.resetOfflineHome())
  await expectResetDone(outcome, harness)
  expect(seenWaits).toContain(Wait.StorageHandoff)
  expect(harness.presences).toHaveLength(2)
})

test('outdated page delegates resetOfflineHome() to startInNewPage and returns Failed if reload throws', async () => {
  const harness = fixture()
  const { reached, gate } = holdReady(harness)

  const first = harness.session.resetOfflineHome()
  await reached
  harness.fs.ownershipLost = true
  harness.fs.onOwnershipLost!(STORAGE_LOST)
  gate.reject(new Error('cleared'))
  const lost = await withinCap(first)
  expect(lost.kind).toBe(ResetOutcomeKind.Failed)
  expect(lost.state.remedy).toBe(Remedy.StartFresh)

  harness.platform.site.reload = async () => {
    harness.events.push(RELOAD)
    throw new Error('navigation refused')
  }
  const second = await withinCap(harness.session.resetOfflineHome())
  expect(harness.events).toContain(RELOAD)
  expect(second.kind).toBe(ResetOutcomeKind.Failed)
  expect(second.state.phase).toBe(Phase.Failed)
  expect(second.state.detail).toContain('navigation refused')
})

function withGlobalEnv(
  overrides: Readonly<Record<string, unknown>>,
  run: () => Promise<void>,
): Promise<void> {
  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, {
      value,
      writable: true,
      configurable: true,
    })
  }
  return run().finally(() => {
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else Reflect.deleteProperty(globalThis, key)
    }
  })
}

function validBrowserEnv(extra: Readonly<Record<string, unknown>>) {
  const topObj = {}
  return {
    isSecureContext: true,
    crossOriginIsolated: true,
    self: topObj,
    top: topObj,
    ...extra,
  }
}

test('loadSession checks browser context before invoking the chunk loader', async () => {
  let called = 0
  const loader = async () => {
    called++
    return { session: fixture().session }
  }
  const topObj = {}

  await withGlobalEnv(
    { isSecureContext: false, crossOriginIsolated: true, self: topObj, top: topObj },
    async () => {
      await expect(loadSession(undefined, loader)).rejects.toThrow('secure context')
    },
  )
  await withGlobalEnv(
    { isSecureContext: true, crossOriginIsolated: false, self: topObj, top: topObj },
    async () => {
      await expect(loadSession(undefined, loader)).rejects.toThrow('Cross-origin isolation')
    },
  )
  await withGlobalEnv(
    { isSecureContext: true, crossOriginIsolated: true, self: {}, top: topObj },
    async () => {
      await expect(loadSession(undefined, loader)).rejects.toThrow('Embedded pages')
    },
  )
  expect(called).toBe(0)
})

test('loadSession loads the session chunk via requiredLoad when context is valid', async () => {
  const expected = fixture().session
  const loadExpected = async () => ({ session: expected })
  let queriedOwner = ''
  const fakeDocument = {
    querySelectorAll() {
      return []
    },
    querySelector(selector: string) {
      if (selector.includes(META_PREFIX)) queriedOwner = selector
      return null
    },
  }
  await withGlobalEnv(validBrowserEnv({ document: fakeDocument }), async () => {
    expect(await loadSession(new AbortController().signal, loadExpected)).toBe(expected)
    expect(queriedOwner).toBe('')
  })

  // With a document build ID and required meta tag present, requiredLoad observes PageLoad.Session.
  const win = new EventTarget()
  const requiredMeta = { content: '/assets/browser-12345678.js' }
  const buildMeta = { content: 'a'.repeat(64) }
  const docWithBuild = Object.assign(new EventTarget(), {
    querySelectorAll(selector: string) {
      return selector === `meta[name="${BUILD_META}"]` ? [buildMeta] : []
    },
    querySelector(selector: string) {
      if (selector === `meta[name="${META_PREFIX}${PageLoad.Session}"]`) {
        queriedOwner = selector
        return requiredMeta
      }
      return null
    },
  })
  await withGlobalEnv(
    validBrowserEnv({
      window: win,
      document: docWithBuild,
      location: new URL('https://example.test/'),
    }),
    async () => {
      expect(await loadSession(new AbortController().signal, loadExpected)).toBe(expected)
      expect(queriedOwner).toBe(`meta[name="${META_PREFIX}${PageLoad.Session}"]`)

      const preloadError = new TypeError('Failed to fetch dynamically imported module')
      const caught = await loadSession(new AbortController().signal, async () => {
        win.dispatchEvent(Object.assign(new Event('vite:preloadError'), { payload: preloadError }))
        throw preloadError
      }).catch((error: unknown) => error)
      expect(caught).toBeInstanceOf(FailedLoad)
    },
  )
})

test('a second offline reset started from the follower Closed notification returns Following then Reset without booting /sbin/init', async () => {
  const harness = fixture()
  await seedCommittedWorkspace(harness.disk)
  await seedHomeFiles(harness.disk, { 'stale.txt': 'remove-me' })
  harness.presenceControl.autoStart = false

  let secondReset: Promise<ResetOutcome> | undefined
  harness.session.onChange = (state) => {
    if (state.phase === Phase.Closed && !state.closing && !secondReset) {
      secondReset = harness.session.resetOfflineHome()
    }
  }

  const firstReset = harness.session.resetOfflineHome()
  await Promise.resolve()
  expect(harness.presences).toHaveLength(1)
  harness.presences[0]!.follow()

  const firstOutcome = await withinCap(firstReset)
  expect(firstOutcome.kind).toBe(ResetOutcomeKind.Following)
  expect(firstOutcome.state.phase).toBe(Phase.Following)
  expect(secondReset).toBeDefined()
  expect(harness.presences).toHaveLength(2)

  harness.presences[1]!.start()
  const secondOutcome = await withinCap(secondReset!)
  await expectResetDone(secondOutcome, harness)
  expect(harness.boots).toHaveLength(0)
})
