import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect } from '@playwright/test'
import { LOCK_PORT_ENV, RM_OPTIONS, startCoordinator } from './warm-coordinator'
import { RUN_DIR_ENV, SEED_DIR_ENV } from './warm-profile'
import { test, WorkspaceProfile } from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })

const runFile = promisify(execFile)

const PLAYWRIGHT_CLI = resolve('node_modules/@playwright/test/cli.js')
const COORDINATOR_MODULE = resolve('tests/e2e/warm-coordinator.ts')
const TARGET_SPEC = 'tests/e2e/line-editing.spec.ts'
const TARGET_TEST = 'moving along a line'
const RUN_PREFIX = 'wos-'
const UPDATE_PREFIX = 'waffle-update-'
const SEED_SUBDIR = 's'
const STAGE_PREFIX = 'stage-'
const CLONE_PREFIX = 'p-'
const STAGE_MARKER_PREFIX = 'STAGE '
const WORKER_TIMEOUT_MS = 30_000
const PLAYWRIGHT_TEST_TIMEOUT_MS = 180_000
const POLL_INTERVAL_MS = 50
const POLL_TIMEOUT_MS = 90_000

const WorkerAction = {
  Hold: 'hold',
  Complete: 'complete',
  Fail: 'fail',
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
  'const [target, portArg, action] = process.argv.slice(1);',
  'const port = Number.parseInt(portArg, 10);',
  `await runOnceAcrossWorkers(target, ${WORKER_TIMEOUT_MS}, async (stageDir) => {`,
  `  if (action === ${JSON.stringify(WorkerAction.Hold)}) {`,
  "    writeFileSync(join(stageDir, 'partial'), 'dirty');",
  `    console.log(${JSON.stringify(STAGE_MARKER_PREFIX)} + stageDir);`,
  '    await new Promise(() => {});',
  '  }',
  `  if (action === ${JSON.stringify(WorkerAction.Fail)}) {`,
  "    writeFileSync(join(stageDir, 'partial'), 'dirty');",
  `    console.log(${JSON.stringify(STAGE_MARKER_PREFIX)} + stageDir);`,
  '    await new Promise((r) => setTimeout(r, 150));',
  "    throw new Error('simulated seed failure');",
  '  }',
  "  if (existsSync(join(stageDir, 'partial'))) throw new Error('dirty stage directory');",
  "  writeFileSync(join(stageDir, 'complete'), 'ok');",
  '}, port);',
  "console.log('DONE');",
].join('\n')

interface SpawnedProcess {
  readonly child: ChildProcess
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>
  output(): string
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
): SpawnedProcess {
  const child = spawn('bun', ['-e', WORKER_SCRIPT, targetDir, String(port), action], {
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

function spawnPlaywright(args: readonly string[], isolatedTmp: string): SpawnedProcess {
  const child = spawn(process.execPath, [PLAYWRIGHT_CLI, 'test', ...args], {
    env: childPlaywrightEnv(isolatedTmp),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return trackProcess(child)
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

async function findLaunchedClone(isolatedTmp: string): Promise<string | undefined> {
  const cloneDir = findRunEntry(isolatedTmp, undefined, CLONE_PREFIX)
  if (!cloneDir) return undefined
  const { stdout } = await runFile('ps', ['-eo', 'args='])
  return stdout.includes(cloneDir) ? cloneDir : undefined
}

function leftoverTempEntries(isolatedTmp: string): string[] {
  return listWithPrefix(isolatedTmp, RUN_PREFIX).concat(listWithPrefix(isolatedTmp, UPDATE_PREFIX))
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

function stopIfAlive(child: ChildProcess): void {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

test('coordinator releases the lease immediately on builder crash and publishes atomically', async ({
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Coordinator recovery is engine-independent.')
  const root = await mkdtemp(join(tmpdir(), 'wos-coord-test-'))
  const coordinator = await startCoordinator()
  try {
    // 1. Queued waiter takes over immediately from a clean stage dir after builder SIGKILL.
    const promotedTarget = join(root, 'promoted')
    const holder = spawnCoordinatorWorker(promotedTarget, coordinator.port, WorkerAction.Hold)
    await expect
      .poll(() => holder.output().includes(STAGE_MARKER_PREFIX), {
        timeout: WORKER_TIMEOUT_MS,
        intervals: [POLL_INTERVAL_MS],
      })
      .toBe(true)
    const waiter = spawnCoordinatorWorker(promotedTarget, coordinator.port, WorkerAction.Complete)
    holder.child.kill('SIGKILL')
    expect((await holder.exited).signal).toBe('SIGKILL')
    expect((await waiter.exited).code).toBe(0)
    expect(readFileSync(join(promotedTarget, 'complete'), 'utf8')).toBe('ok')
    expect(existsSync(join(promotedTarget, 'partial'))).toBe(false)

    // 2. Fresh replacement worker spawned after builder SIGKILL starts cleanly with no stale lock.
    const replacementTarget = join(root, 'replacement')
    const crashed = spawnCoordinatorWorker(replacementTarget, coordinator.port, WorkerAction.Hold)
    await expect
      .poll(() => crashed.output().includes(STAGE_MARKER_PREFIX), {
        timeout: WORKER_TIMEOUT_MS,
        intervals: [POLL_INTERVAL_MS],
      })
      .toBe(true)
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

    // 3. Builder error cleans its stage dir and fails queued/subsequent workers promptly.
    const failRoot = join(root, 'fail-case')
    const failedTarget = join(failRoot, 'failed')
    const failing = spawnCoordinatorWorker(failedTarget, coordinator.port, WorkerAction.Fail)
    await expect
      .poll(() => failing.output().includes(STAGE_MARKER_PREFIX), {
        timeout: WORKER_TIMEOUT_MS,
        intervals: [POLL_INTERVAL_MS],
      })
      .toBe(true)
    const blocked = spawnCoordinatorWorker(failedTarget, coordinator.port, WorkerAction.Complete)
    const [failResult, blockedResult] = await Promise.all([failing.exited, blocked.exited])
    expect(failResult.code).not.toBe(0)
    expect(blockedResult.code).not.toBe(0)
    expect(blocked.output()).toContain('simulated seed failure')
    expect(existsSync(failedTarget)).toBe(false)
    expect(listWithPrefix(failRoot, STAGE_PREFIX)).toEqual([])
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
  const isolatedTmp = await mkdtemp(join(tmpdir(), 'wos-int-'))
  const run = spawnPlaywright(
    ['--project=chromium', '--workers=1', '--reporter=line', TARGET_SPEC],
    isolatedTmp,
  )
  try {
    await expect
      .poll(
        async () => {
          assertStillRunning(run)
          return findLaunchedClone(isolatedTmp)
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
    expect(leftoverTempEntries(isolatedTmp)).toEqual([])
  } finally {
    stopIfAlive(run.child)
    await rm(isolatedTmp, RM_OPTIONS)
  }
})

test('a replacement worker finishes seeding cleanly when the first worker is killed mid-seed', async ({
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Seed recovery is engine-independent.')
  test.setTimeout(PLAYWRIGHT_TEST_TIMEOUT_MS)
  const isolatedTmp = await mkdtemp(join(tmpdir(), 'wos-kill-'))
  const run = spawnPlaywright(
    [
      '--project=chromium',
      '--workers=1',
      '--repeat-each=2',
      '--reporter=line',
      TARGET_SPEC,
      '--grep',
      TARGET_TEST,
    ],
    isolatedTmp,
  )
  try {
    await expect
      .poll(
        () => {
          assertStillRunning(run)
          return findRunEntry(isolatedTmp, SEED_SUBDIR, STAGE_PREFIX)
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
    expect(leftoverTempEntries(isolatedTmp)).toEqual([])
  } finally {
    stopIfAlive(run.child)
    await rm(isolatedTmp, RM_OPTIONS)
  }
})
