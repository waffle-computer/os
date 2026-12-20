import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { BrowserType, Page } from '@playwright/test'
import { isReadyMarkerPresent, RM_OPTIONS, runOnceAcrossWorkers } from './warm-coordinator'

const runFile = promisify(execFile)

export const RUN_DIR_ENV = 'WAFFLE_E2E_RUN_DIR'
export const SEED_DIR_ENV = 'WAFFLE_E2E_SEED_DIR'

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
const ORIGIN_HASH_LEN = 8
const PROFILE_PREFIX = 'p-'
const HOME_PREFIX = 'h-'

/**
 * Pure HTTP disk caches safe to drop from the copied seed; keep Firefox startupCache.
 * Playwright WebKit stores its network disk cache at WebKitCache (Linux WPE/GTK3),
 * cache/WebKitCache (Linux GTK4), NetworkCache (macOS), or Cache (Windows).
 */
export const HTTP_CACHE_DIRS: Readonly<Record<string, readonly string[]>> = {
  [BrowserEngine.Chromium]: ['Default/Cache'],
  [BrowserEngine.Firefox]: ['cache2'],
  [BrowserEngine.WebKit]: ['WebKitCache', 'cache/WebKitCache', 'NetworkCache', 'Cache'],
}

export interface ProfileDirs {
  readonly profileDir: string
  readonly homeDir?: string
}

function needsStorageHome(browser: BrowserType): boolean {
  return process.platform === Platform.Darwin && browser.name() === BrowserEngine.WebKit
}

function profileDirsFor(root: string, withHome: boolean): ProfileDirs {
  return {
    profileDir: join(root, 'p'),
    homeDir: withHome ? join(root, 'h') : undefined,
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

async function stripHttpCaches(browserName: string, profileDir: string): Promise<void> {
  const dirs = HTTP_CACHE_DIRS[browserName] ?? []
  await Promise.all(dirs.map((rel) => rm(join(profileDir, rel), RM_OPTIONS)))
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
  const root = process.env[SEED_DIR_ENV]
  if (!root) return undefined
  return join(root, seedKey(browserName, baseURL))
}

export function seedProfileDir(browserName: string, baseURL: string): string | undefined {
  const baseDir = seedBaseDir(browserName, baseURL)
  if (!baseDir) return undefined
  return profileDirsFor(baseDir, false).profileDir
}

export function isWarmSeedReady(browserName: string, baseURL: string): boolean {
  const baseDir = seedBaseDir(browserName, baseURL)
  if (!baseDir) return true
  return isReadyMarkerPresent(baseDir)
}

async function prepareSeed(
  browser: BrowserType,
  baseURL: string,
  seedPage: (page: Page) => Promise<void>,
): Promise<ProfileDirs | undefined> {
  const baseDir = seedBaseDir(browser.name(), baseURL)
  if (!baseDir) return undefined
  const withHome = needsStorageHome(browser)
  await runOnceAcrossWorkers(baseDir, SEED_TIMEOUT_MS, (stageDir) =>
    buildSeed(browser, baseURL, profileDirsFor(stageDir, withHome), seedPage),
  )
  return profileDirsFor(baseDir, withHome)
}

/**
 * Provides an isolated per-test copy of a fully-provisioned persistent browser profile under the
 * short run root owned by global teardown, while still removing each clone promptly after the test.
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
  const cloneRoot = process.env[RUN_DIR_ENV] ?? tmpdir()
  const profileDir = await mkdtemp(join(cloneRoot, PROFILE_PREFIX))
  const homeDir = seed.homeDir ? await mkdtemp(join(cloneRoot, HOME_PREFIX)) : undefined
  try {
    const copies = [copyDirectory(seed.profileDir, profileDir)]
    if (seed.homeDir && homeDir) copies.push(copyDirectory(seed.homeDir, homeDir))
    await Promise.all(copies)
    await use({ profileDir, homeDir })
  } finally {
    const removals = [rm(profileDir, RM_OPTIONS)]
    if (homeDir) removals.push(rm(homeDir, RM_OPTIONS))
    await Promise.all(removals)
  }
}
