import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect, type Route } from '@playwright/test'
import { ShellMode } from '../../src/shell-mode'
import { watchResources } from './console-resources'
import { navigate, navigateWith } from './navigation'
import {
  findPidsMatchingText,
  LOCK_PORT_ENV,
  registerManagedChild,
  RM_OPTIONS,
  startCoordinator,
  unregisterManagedChild,
} from './warm-coordinator'
import { HTTP_CACHE_DIRS, RUN_DIR_ENV, SEED_DIR_ENV, seedProfileDir } from './warm-profile'
import {
  closeSession,
  current,
  ready,
  shellUrl,
  test,
  TOTAL_PROGRAMS,
  WorkspaceProfile,
} from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })

const runFile = promisify(execFile)

const PLAYWRIGHT_CLI = resolve('node_modules/@playwright/test/cli.js')
const COORDINATOR_MODULE = resolve('tests/e2e/warm-coordinator.ts')
const SELF_SPEC = 'tests/e2e/warm-profile.spec.ts'
const TARGET_SPEC = 'tests/e2e/line-editing.spec.ts'
const TARGET_TEST = 'moving along a line'
const NESTED_SIGINT_TEST = 'SIGINT during an active warm-profile test'
const RUN_PREFIX = 'wos-'
const UPDATE_PREFIX = 'waffle-update-'
const NESTED_TMP_PREFIX = 'wn-'
const NESTED_OUT_PREFIX = 'wo-'
const SEED_SUBDIR = 's'
const STAGE_PREFIX = 'st-'
const CLONE_PREFIX = 'p-'
const STAGE_MARKER_PREFIX = 'STAGE '
const PUBLISHED_MARKER = 'PUBLISHED'
const WORKER_TIMEOUT_MS = 30_000
const PLAYWRIGHT_TEST_TIMEOUT_MS = 180_000
const POLL_INTERVAL_MS = 50
const POLL_TIMEOUT_MS = 90_000
const HTTP_OK = 200
const HELD_DOC_TIMEOUT_MS = 1_500
const HELD_DOC_STALL_CHECK_MS = 400
const HELD_DOC_PROBE_TIMEOUT_MS = 300

const ConditionalHeader = {
  IfNoneMatch: 'if-none-match',
  IfModifiedSince: 'if-modified-since',
} as const

const WorkerAction = {
  Hold: 'hold',
  Complete: 'complete',
  FailOnGate: 'fail-on-gate',
  PublishAndHold: 'publish-and-hold',
  FailAndHold: 'fail-and-hold',
  ForbidRebuild: 'forbid-rebuild',
} as const

type WorkerActionValue = (typeof WorkerAction)[keyof typeof WorkerAction]

const STRIPPED_ENV_KEYS = [
  'PREVIEW_PORT',
  'WAFFLE_UPDATE_DIR',
  RUN_DIR_ENV,
  SEED_DIR_ENV,
  LOCK_PORT_ENV,
  'PW_WORKERS',
  'CI',
] as const

const WORKER_SCRIPT = [
  "import { existsSync, writeFileSync } from 'node:fs';",
  "import { join } from 'node:path';",
  `import { runOnceAcrossWorkers } from ${JSON.stringify(COORDINATOR_MODULE)};`,
  'const [target, portArg, action, gatePath] = process.argv.slice(1);',
  'const port = Number.parseInt(portArg, 10);',
  'const holdBeforeNotify = () => {',
  `  console.log(${JSON.stringify(PUBLISHED_MARKER)});`,
  '  return new Promise<void>(() => {});',
  '};',
  `const beforeNotify = action === ${JSON.stringify(WorkerAction.PublishAndHold)} || action === ${JSON.stringify(WorkerAction.FailAndHold)} ? holdBeforeNotify : undefined;`,
  `await runOnceAcrossWorkers(target, ${WORKER_TIMEOUT_MS}, async (stageDir) => {`,
  `  if (action === ${JSON.stringify(WorkerAction.ForbidRebuild)}) {`,
  "    throw new Error('must not rebuild published target');",
  '  }',
  `  if (action === ${JSON.stringify(WorkerAction.Hold)}) {`,
  "    writeFileSync(join(stageDir, 'partial'), 'dirty');",
  `    console.log(${JSON.stringify(STAGE_MARKER_PREFIX)} + stageDir);`,
  '    await new Promise(() => {});',
  '  }',
  `  if (action === ${JSON.stringify(WorkerAction.FailOnGate)}) {`,
  "    writeFileSync(join(stageDir, 'partial'), 'dirty');",
  `    console.log(${JSON.stringify(STAGE_MARKER_PREFIX)} + stageDir);`,
  '    while (!existsSync(gatePath)) await new Promise((r) => setTimeout(r, 15));',
  "    throw new Error('simulated seed failure');",
  '  }',
  `  if (action === ${JSON.stringify(WorkerAction.PublishAndHold)}) {`,
  `    console.log(${JSON.stringify(STAGE_MARKER_PREFIX)} + stageDir);`,
  '    while (!existsSync(gatePath)) await new Promise((r) => setTimeout(r, 15));',
  "    writeFileSync(join(stageDir, 'complete'), 'ok');",
  '    return;',
  '  }',
  `  if (action === ${JSON.stringify(WorkerAction.FailAndHold)}) {`,
  `    console.log(${JSON.stringify(STAGE_MARKER_PREFIX)} + stageDir);`,
  '    while (!existsSync(gatePath)) await new Promise((r) => setTimeout(r, 15));',
  "    throw new Error('post-marker failure');",
  '  }',
  "  if (existsSync(join(stageDir, 'partial'))) throw new Error('dirty stage directory');",
  "  writeFileSync(join(stageDir, 'complete'), 'ok');",
  '}, { port, beforeNotify });',
  "console.log('DONE');",
].join('\n')

interface SpawnedProcess {
  readonly child: ChildProcess
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>
  output(): string
}

interface ManagedPlaywrightRun extends SpawnedProcess {
  readonly scratchDir: string
  readonly outputDir: string
  cleanup(): Promise<void>
}

function trackProcess(child: ChildProcess): SpawnedProcess {
  let text = ''
  child.stdout?.on('data', (chunk: Buffer) => {
    text += chunk.toString('utf8')
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    text += chunk.toString('utf8')
  })
  const exited = new Promise<{
    readonly code: number | null
    readonly signal: NodeJS.Signals | null
  }>((resolveExit) => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }))
  })
  return { child, exited, output: () => text }
}

function spawnCoordinatorWorker(
  targetDir: string,
  port: number,
  action: WorkerActionValue,
  gatePath = '',
): SpawnedProcess {
  const child = spawn('bun', ['-e', WORKER_SCRIPT, targetDir, String(port), action, gatePath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return trackProcess(child)
}

function childPlaywrightEnv(isolatedTmp: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of STRIPPED_ENV_KEYS) delete env[key]
  env.TMPDIR = isolatedTmp
  env.TEMP = isolatedTmp
  env.TMP = isolatedTmp
  env.PW_WORKERS = '1'
  return env
}

function outerScratchParent(): string {
  return process.env[RUN_DIR_ENV] ?? tmpdir()
}

async function startManagedPlaywright(args: readonly string[]): Promise<ManagedPlaywrightRun> {
  const parent = outerScratchParent()
  const [scratchDir, outputDir] = await Promise.all([
    mkdtemp(join(parent, NESTED_TMP_PREFIX)),
    mkdtemp(join(parent, NESTED_OUT_PREFIX)),
  ])
  const child = spawn(
    process.execPath,
    [PLAYWRIGHT_CLI, 'test', `--output=${outputDir}`, ...args],
    {
      env: childPlaywrightEnv(scratchDir),
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  const tracked = trackProcess(child)
  const pid = child.pid!
  await registerManagedChild(pid, scratchDir)
  return {
    ...tracked,
    scratchDir,
    outputDir,
    async cleanup() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGINT')
        await tracked.exited
      }
      await unregisterManagedChild(pid)
      await Promise.all([rm(scratchDir, RM_OPTIONS), rm(outputDir, RM_OPTIONS)])
    },
  }
}

function listWithPrefix(dir: string, prefix: string): string[] {
  try {
    return readdirSync(dir).filter((name) => name.startsWith(prefix))
  } catch {
    return []
  }
}

function findRunEntry(
  isolatedTmp: string,
  subDir: string | undefined,
  prefix: string,
): string | undefined {
  for (const runName of listWithPrefix(isolatedTmp, RUN_PREFIX)) {
    const parent = subDir ? join(isolatedTmp, runName, subDir) : join(isolatedTmp, runName)
    const match = listWithPrefix(parent, prefix)[0]
    if (match) return join(parent, match)
  }
  return undefined
}

function findNestedSeedStage(outerTmp: string): string | undefined {
  for (const outerRun of listWithPrefix(outerTmp, RUN_PREFIX)) {
    const outerRunDir = join(outerTmp, outerRun)
    for (const nestedTmp of listWithPrefix(outerRunDir, NESTED_TMP_PREFIX)) {
      const stage = findRunEntry(join(outerRunDir, nestedTmp), SEED_SUBDIR, STAGE_PREFIX)
      if (stage) return stage
    }
  }
  return undefined
}

async function findLaunchedClone(isolatedTmp: string): Promise<string | undefined> {
  const cloneDir = findRunEntry(isolatedTmp, undefined, CLONE_PREFIX)
  if (!cloneDir) return undefined
  const pids = await findPidsMatchingText(cloneDir)
  return pids.length > 0 ? cloneDir : undefined
}

function leftoverTempEntries(isolatedTmp: string): string[] {
  return [RUN_PREFIX, UPDATE_PREFIX, NESTED_TMP_PREFIX, NESTED_OUT_PREFIX].flatMap((prefix) =>
    listWithPrefix(isolatedTmp, prefix),
  )
}

async function findWorkerPids(parentPid: number): Promise<number[]> {
  const { stdout } = await runFile('ps', ['-eo', 'pid=,ppid=,args='])
  const pids: number[] = []
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (!match) continue
    const pid = Number.parseInt(match[1]!, 10)
    const ppid = Number.parseInt(match[2]!, 10)
    if (ppid === parentPid && match[3]!.includes('worker')) pids.push(pid)
  }
  return pids
}

function assertStillRunning(run: SpawnedProcess): void {
  if (run.child.exitCode === null && run.child.signalCode === null) return
  throw new Error(
    `Child Playwright exited early (code=${run.child.exitCode}, signal=${run.child.signalCode}):\n${run.output()}`,
  )
}

async function waitForOutput(proc: SpawnedProcess, text: string): Promise<void> {
  await expect
    .poll(() => proc.output().includes(text), {
      timeout: WORKER_TIMEOUT_MS,
      intervals: [POLL_INTERVAL_MS],
    })
    .toBe(true)
}

async function waitForQueuedWaiters(
  coordinator: Awaited<ReturnType<typeof startCoordinator>>,
  target: string,
  count: number,
): Promise<void> {
  await expect
    .poll(() => coordinator.waiterCount(target), {
      timeout: WORKER_TIMEOUT_MS,
      intervals: [POLL_INTERVAL_MS],
    })
    .toBe(count)
}

test('coordinator releases the lease immediately on builder crash and keeps published targets immutable', async ({
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Coordinator recovery is engine-independent.')
  const root = await mkdtemp(join(outerScratchParent(), 'c-'))
  const coordinator = await startCoordinator()
  try {
    // 1. Synchronized queued waiter takes over cleanly after mid-stage builder SIGKILL.
    const promotedTarget = join(root, 'promoted')
    const holder = spawnCoordinatorWorker(promotedTarget, coordinator.port, WorkerAction.Hold)
    await waitForOutput(holder, STAGE_MARKER_PREFIX)
    const waiter = spawnCoordinatorWorker(promotedTarget, coordinator.port, WorkerAction.Complete)
    await waitForQueuedWaiters(coordinator, promotedTarget, 1)
    holder.child.kill('SIGKILL')
    expect((await holder.exited).signal).toBe('SIGKILL')
    expect((await waiter.exited).code).toBe(0)
    expect(readFileSync(join(promotedTarget, 'complete'), 'utf8')).toBe('ok')
    expect(existsSync(join(promotedTarget, 'partial'))).toBe(false)

    // 2. Fresh replacement worker spawned after builder SIGKILL starts cleanly with no stale lock.
    const replacementTarget = join(root, 'replacement')
    const crashed = spawnCoordinatorWorker(replacementTarget, coordinator.port, WorkerAction.Hold)
    await waitForOutput(crashed, STAGE_MARKER_PREFIX)
    crashed.child.kill('SIGKILL')
    expect((await crashed.exited).signal).toBe('SIGKILL')
    const replacement = spawnCoordinatorWorker(
      replacementTarget,
      coordinator.port,
      WorkerAction.Complete,
    )
    expect((await replacement.exited).code).toBe(0)
    expect(readFileSync(join(replacementTarget, 'complete'), 'utf8')).toBe('ok')
    expect(existsSync(join(replacementTarget, 'partial'))).toBe(false)

    // 3. Builder error cleans its stage dir and fails both queued and late callers promptly.
    const failRoot = join(root, 'fail-case')
    const failedTarget = join(failRoot, 'failed')
    const gatePath = join(root, 'fail-gate')
    const failing = spawnCoordinatorWorker(
      failedTarget,
      coordinator.port,
      WorkerAction.FailOnGate,
      gatePath,
    )
    await waitForOutput(failing, STAGE_MARKER_PREFIX)
    const blocked = spawnCoordinatorWorker(failedTarget, coordinator.port, WorkerAction.Complete)
    await waitForQueuedWaiters(coordinator, failedTarget, 1)
    writeFileSync(gatePath, '')
    const [failResult, blockedResult] = await Promise.all([failing.exited, blocked.exited])
    expect(failResult.code).not.toBe(0)
    expect(blockedResult.code).not.toBe(0)
    expect(blocked.output()).toContain('simulated seed failure')
    const lateAfterFail = spawnCoordinatorWorker(
      failedTarget,
      coordinator.port,
      WorkerAction.Complete,
    )
    expect((await lateAfterFail.exited).code).not.toBe(0)
    expect(lateAfterFail.output()).toContain('simulated seed failure')
    expect(existsSync(failedTarget)).toBe(false)
    expect(listWithPrefix(failRoot, STAGE_PREFIX)).toEqual([])

    // 4. SIGKILL immediately after marker rename never deletes or rebuilds the published target.
    const publishedTarget = join(root, 'published')
    const publishGate = join(root, 'publish-gate')
    const publisher = spawnCoordinatorWorker(
      publishedTarget,
      coordinator.port,
      WorkerAction.PublishAndHold,
      publishGate,
    )
    await waitForOutput(publisher, STAGE_MARKER_PREFIX)
    const queuedAfterPublish = spawnCoordinatorWorker(
      publishedTarget,
      coordinator.port,
      WorkerAction.ForbidRebuild,
    )
    await waitForQueuedWaiters(coordinator, publishedTarget, 1)
    writeFileSync(publishGate, '')
    await waitForOutput(publisher, PUBLISHED_MARKER)
    const publishedFile = join(publishedTarget, 'complete')
    const originalInode = statSync(publishedFile).ino
    publisher.child.kill('SIGKILL')
    expect((await publisher.exited).signal).toBe('SIGKILL')

    let polling = true
    const readerLoop = (async () => {
      let reads = 0
      while (polling) {
        expect(readFileSync(publishedFile, 'utf8')).toBe('ok')
        reads++
        await new Promise((r) => setTimeout(r, 5))
      }
      return reads
    })()
    const lateReader = spawnCoordinatorWorker(
      publishedTarget,
      coordinator.port,
      WorkerAction.ForbidRebuild,
    )
    const [queuedExit, lateExit] = await Promise.all([queuedAfterPublish.exited, lateReader.exited])
    polling = false
    expect(await readerLoop).toBeGreaterThan(0)
    expect(queuedExit.code).toBe(0)
    expect(lateExit.code).toBe(0)
    expect(statSync(publishedFile).ino).toBe(originalInode)

    // 5. SIGKILL right after failure marker rename relays failure without rebuilding.
    const postFailTarget = join(root, 'post-fail')
    const postFailGate = join(root, 'post-fail-gate')
    const failingPublisher = spawnCoordinatorWorker(
      postFailTarget,
      coordinator.port,
      WorkerAction.FailAndHold,
      postFailGate,
    )
    await waitForOutput(failingPublisher, STAGE_MARKER_PREFIX)
    const queuedAfterFail = spawnCoordinatorWorker(
      postFailTarget,
      coordinator.port,
      WorkerAction.ForbidRebuild,
    )
    await waitForQueuedWaiters(coordinator, postFailTarget, 1)
    writeFileSync(postFailGate, '')
    await waitForOutput(failingPublisher, PUBLISHED_MARKER)
    failingPublisher.child.kill('SIGKILL')
    expect((await failingPublisher.exited).signal).toBe('SIGKILL')
    expect((await queuedAfterFail.exited).code).not.toBe(0)
    expect(queuedAfterFail.output()).toContain('post-marker failure')
  } finally {
    await coordinator.close()
    await rm(root, RM_OPTIONS)
  }
})

test('SIGINT during an active warm-profile test cleans up cloned profiles under isolated TMPDIR', async ({
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Global teardown cleanup is engine-independent.')
  test.setTimeout(PLAYWRIGHT_TEST_TIMEOUT_MS)
  const run = await startManagedPlaywright([
    '--project=chromium',
    '--workers=1',
    '--reporter=line',
    TARGET_SPEC,
  ])
  try {
    await expect
      .poll(
        async () => {
          assertStillRunning(run)
          return findLaunchedClone(run.scratchDir)
        },
        {
          timeout: POLL_TIMEOUT_MS,
          intervals: [POLL_INTERVAL_MS],
        },
      )
      .toBeDefined()
    run.child.kill('SIGINT')
    const exit = await run.exited
    expect(exit.code !== 0 || exit.signal === 'SIGINT').toBe(true)
    expect(leftoverTempEntries(run.scratchDir)).toEqual([])
  } finally {
    await run.cleanup()
  }
})

test('a replacement worker finishes seeding cleanly when the first worker is killed mid-seed', async ({
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Seed recovery is engine-independent.')
  test.setTimeout(PLAYWRIGHT_TEST_TIMEOUT_MS)
  const run = await startManagedPlaywright([
    '--project=chromium',
    '--workers=1',
    '--repeat-each=2',
    '--reporter=line',
    TARGET_SPEC,
    '--grep',
    TARGET_TEST,
  ])
  try {
    await expect
      .poll(
        () => {
          assertStillRunning(run)
          return findRunEntry(run.scratchDir, SEED_SUBDIR, STAGE_PREFIX)
        },
        {
          timeout: POLL_TIMEOUT_MS,
          intervals: [POLL_INTERVAL_MS],
        },
      )
      .toBeDefined()
    const runnerPid = run.child.pid!
    const workerPids = await findWorkerPids(runnerPid)
    expect(workerPids.length).toBeGreaterThan(0)
    for (const pid of workerPids) process.kill(pid, 'SIGKILL')

    const exit = await run.exited
    expect(exit.code).not.toBe(0)
    expect(run.output()).toContain('1 passed')
    expect(run.output()).toContain('1 failed')
    expect(leftoverTempEntries(run.scratchDir)).toEqual([])
  } finally {
    await run.cleanup()
  }
})

test('SIGINT to an outer runner stops nested Playwright children and cleans all scratch directories', async ({
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Outer teardown cleanup is engine-independent.')
  test.setTimeout(PLAYWRIGHT_TEST_TIMEOUT_MS)
  const outer = await startManagedPlaywright([
    '--project=chromium',
    '--workers=1',
    '--reporter=line',
    SELF_SPEC,
    '--grep',
    NESTED_SIGINT_TEST,
  ])
  try {
    await expect
      .poll(
        () => {
          assertStillRunning(outer)
          return findNestedSeedStage(outer.scratchDir)
        },
        {
          timeout: POLL_TIMEOUT_MS,
          intervals: [POLL_INTERVAL_MS],
        },
      )
      .toBeDefined()
    outer.child.kill('SIGINT')
    const exit = await outer.exited
    expect(exit.code !== 0 || exit.signal === 'SIGINT').toBe(true)
    expect(await findPidsMatchingText(outer.scratchDir)).toEqual([])
    expect(leftoverTempEntries(outer.scratchDir)).toEqual([])
  } finally {
    await outer.cleanup()
  }
})

function holdFetchedDocument(release: Promise<void>, onHit: () => void) {
  return async (route: Route) => {
    onHit()
    await route.fetch()
    await release
    await route.abort().catch(() => {})
  }
}

test.describe('warm profile HTTP cache stripping', () => {
  test.use({ workspaceProfile: WorkspaceProfile.Warm })

  test('cloned warm profiles drop HTTP disk caches and serve 200 on initial navigation with OPFS intact', async ({
    browserName,
    baseURL,
    page,
  }) => {
    const cacheDirs = HTTP_CACHE_DIRS[browserName] ?? []
    expect(cacheDirs.length).toBeGreaterThan(0)
    const seedProfile = baseURL ? seedProfileDir(browserName, baseURL) : undefined
    expect(seedProfile).toBeDefined()
    for (const rel of cacheDirs) {
      expect(existsSync(join(seedProfile!, rel))).toBe(false)
    }

    const watched = await watchResources(page)
    const response = await navigate(page, shellUrl('/', ShellMode.Console))
    expect(response?.status()).toBe(HTTP_OK)
    const requestHeaders = await response!.request().allHeaders()
    expect(requestHeaders[ConditionalHeader.IfNoneMatch]).toBeUndefined()
    expect(requestHeaders[ConditionalHeader.IfModifiedSince]).toBeUndefined()

    await ready(page)
    const session = await current(page)
    expect(await session.evaluate((s) => s.status())).toMatchObject({
      pending: 0,
      installed: TOTAL_PROGRAMS,
      failed: 0,
    })
    await closeSession(page)
    await watched.expectTextOnly()
  })

  test('held document route calling route.fetch() fails closed without retrying on Linux WebKit', async ({
    browserName,
    page,
  }) => {
    test.skip(
      browserName !== 'webkit' || process.platform !== 'linux',
      'Provisional-load stall recovery applies only to Linux WebKit.',
    )
    let routeHits = 0
    const release = Promise.withResolvers<void>()
    await page.route(
      '/',
      holdFetchedDocument(release.promise, () => {
        routeHits++
      }),
      { times: 1 },
    )
    try {
      await expect(
        navigateWith(page, ['/', { timeout: HELD_DOC_TIMEOUT_MS }], {
          stallCheckMs: HELD_DOC_STALL_CHECK_MS,
          probeTimeoutMs: HELD_DOC_PROBE_TIMEOUT_MS,
        }),
      ).rejects.toThrow(/Timeout/)
      expect(routeHits).toBe(1)
    } finally {
      release.resolve()
    }
  })
})
