import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import type { BrowserType, Page } from '@playwright/test'

const runFile = promisify(execFile)

export const WorkspaceProfile = {
  Warm: 'warm',
  Cold: 'cold',
} as const

export type WorkspaceProfileValue = (typeof WorkspaceProfile)[keyof typeof WorkspaceProfile]

const BrowserEngine = {
  Chromium: 'chromium',
  Firefox: 'firefox',
  WebKit: 'webkit',
} as const

const Platform = {
  Linux: 'linux',
  Darwin: 'darwin',
} as const

export const SEED_TIMEOUT_MS = 180_000
const SEED_POLL_MS = 100
const ORIGIN_HASH_LEN = 8
const RM_MAX_RETRIES = 10

/** Pure HTTP response caches safe to drop from the copied seed; keep Firefox startupCache and WebKitCache. */
const HTTP_CACHE_DIRS: Readonly<Record<string, readonly string[]>> = {
  [BrowserEngine.Chromium]: ['Default/Cache'],
  [BrowserEngine.Firefox]: ['cache2'],
}

export interface ProfileDirs {
  readonly profileDir: string
  readonly homeDir?: string
}

function needsStorageHome(browser: BrowserType): boolean {
  return process.platform === Platform.Darwin && browser.name() === BrowserEngine.WebKit
}

function tryAcquireLock(lockDir: string): boolean {
  try {
    mkdirSync(lockDir)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
}

async function copyDirectory(source: string, target: string): Promise<void> {
  if (process.platform === Platform.Linux) {
    await runFile('cp', ['-a', '--reflink=auto', `${source}/.`, target])
    return
  }
  if (process.platform === Platform.Darwin) {
    try {
      await runFile('cp', ['-Rc', `${source}/.`, target])
      return
    } catch {
      // Fall back when the filesystem does not support APFS clones.
    }
  }
  await cp(source, target, { recursive: true })
}

async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(path)) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs} ms waiting for ${path}`)
    }
    await sleep(SEED_POLL_MS)
  }
}

async function stripHttpCaches(browserName: string, profileDir: string): Promise<void> {
  const dirs = HTTP_CACHE_DIRS[browserName] ?? []
  await Promise.all(dirs.map((rel) => rm(join(profileDir, rel), { recursive: true, force: true })))
}

async function buildSeed(
  browser: BrowserType,
  baseURL: string,
  dirs: ProfileDirs,
  seedPage: (page: Page) => Promise<void>,
): Promise<void> {
  mkdirSync(dirs.profileDir, { recursive: true })
  if (dirs.homeDir) mkdirSync(dirs.homeDir, { recursive: true })
  const env = dirs.homeDir ? { env: { ...process.env, CFFIXED_USER_HOME: dirs.homeDir } } : {}
  const context = await browser.launchPersistentContext(dirs.profileDir, { baseURL, ...env })
  try {
    const page = context.pages()[0] ?? (await context.newPage())
    await seedPage(page)
  } finally {
    await context.close()
  }
  await stripHttpCaches(browser.name(), dirs.profileDir)
}

function seedKey(browserName: string, baseURL: string): string {
  const originHash = createHash('sha256').update(baseURL).digest('hex').slice(0, ORIGIN_HASH_LEN)
  return `${browserName}-${originHash}`
}

function seedBaseDir(browserName: string, baseURL: string): string | undefined {
  const root = process.env.WAFFLE_E2E_SEED_DIR
  if (!root) return undefined
  return join(root, seedKey(browserName, baseURL))
}

export function isWarmSeedReady(browserName: string, baseURL: string): boolean {
  const baseDir = seedBaseDir(browserName, baseURL)
  if (!baseDir) return true
  return existsSync(`${baseDir}.ready`)
}

export async function runOnceAcrossWorkers(
  baseDir: string,
  timeoutMs: number,
  work: () => Promise<void>,
): Promise<void> {
  const lockDir = `${baseDir}.building`
  const donePath = `${baseDir}.ready`
  if (tryAcquireLock(lockDir)) {
    try {
      await work()
      writeFileSync(donePath, '')
    } catch (error) {
      writeFileSync(donePath, String(error))
      throw error
    }
  }
  await waitForFile(donePath, timeoutMs)
  assert.equal(readFileSync(donePath, 'utf8'), '')
}

async function prepareSeed(
  browser: BrowserType,
  baseURL: string,
  seedPage: (page: Page) => Promise<void>,
): Promise<ProfileDirs | undefined> {
  const baseDir = seedBaseDir(browser.name(), baseURL)
  if (!baseDir) return undefined
  const dirs: ProfileDirs = {
    profileDir: join(baseDir, 'p'),
    homeDir: needsStorageHome(browser) ? join(baseDir, 'h') : undefined,
  }
  await runOnceAcrossWorkers(baseDir, SEED_TIMEOUT_MS, () =>
    buildSeed(browser, baseURL, dirs, seedPage),
  )
  return dirs
}

/**
 * Provides an isolated per-test copy of a fully-provisioned persistent browser profile.
 * Directories use short prefixes to stay well within Linux's 107-byte Unix socket limit.
 */
export async function withWarmProfile(
  browser: BrowserType,
  baseURL: string,
  seedPage: (page: Page) => Promise<void>,
  use: (dirs: ProfileDirs) => Promise<void>,
): Promise<void> {
  const seed = await prepareSeed(browser, baseURL, seedPage)
  if (!seed) {
    await use({ profileDir: '' })
    return
  }
  const profileDir = await mkdtemp(join(tmpdir(), 'wos-'))
  const homeDir = seed.homeDir ? await mkdtemp(join(tmpdir(), 'wos-h-')) : undefined
  try {
    const copies = [copyDirectory(seed.profileDir, profileDir)]
    if (seed.homeDir && homeDir) copies.push(copyDirectory(seed.homeDir, homeDir))
    await Promise.all(copies)
    await use({ profileDir, homeDir })
  } finally {
    const removals = [rm(profileDir, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES })]
    if (homeDir) {
      removals.push(rm(homeDir, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES }))
    }
    await Promise.all(removals)
  }
}
