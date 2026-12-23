import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  test as base,
  expect,
  type BrowserContext,
  type BrowserType,
  type Page,
} from '@playwright/test'
import type { Runtime } from '@waffle-os/runtime'
import type { Provisioner } from '../../src/session/provision'
import type { Session } from '../../src/session/session'
import { Phase } from '../../src/session/state'
import { WORKSPACE } from '../../src/session/storage'
import { SHELL_QUERY_PARAM } from '../../src/ui/shell/mode'
import { ShellMode, type ShellModeValue } from '../../src/wm'
import { US_OPTION_SHIFT } from '../mac-keyboard'
import { navigate, trackDocumentRoutes } from './navigation'
import {
  isWarmSeedReady,
  RUN_DIR_ENV,
  SEED_TIMEOUT_MS,
  withWarmProfile,
  WorkspaceProfile,
  type WorkspaceProfileValue,
} from './warm-profile'

export { WorkspaceProfile, type WorkspaceProfileValue }

/** Host prompts live only in the confirm bar; a terminal never shows them. */
const HOST_PROMPT = /Press Enter to/
/** The programs the image installs, Python with its library counted as one. */
export const TOTAL_PROGRAMS = 48
export const SESSION_MODULE = /\/assets\/browser-(?!workspace-disk-)/

export async function screen(page: Page) {
  return page.evaluate(async () => {
    const url = performance
      .getEntriesByType('resource')
      .find((entry) => /\/assets\/desktop-.*\.js$/.test(entry.name))?.name
    if (!url) return ''
    const { visibleLines } = (await import(url)) as { visibleLines(): readonly string[] }
    return visibleLines()
      .map((line) => line.trimEnd())
      .join('\n')
      .trimEnd()
  })
}

export const BOOT_TIMEOUT_MS = 60_000

export async function ready(page: Page) {
  await expect(page.getByRole('status')).toContainText('Ready', { timeout: BOOT_TIMEOUT_MS })
  await expect(page.getByRole('status')).toContainText('/home/user · OPFS')
  await expect.poll(() => screen(page), { timeout: BOOT_TIMEOUT_MS }).toMatch(/~ \$$/)
}

/** `url` with the shell mode pinned, unless it already names one. */
export function shellUrl(url: string, mode: ShellModeValue): string {
  const absolute = /^https?:/.test(url)
  const parsed = new URL(url, 'http://localhost')
  if (!parsed.searchParams.has(SHELL_QUERY_PARAM)) parsed.searchParams.set(SHELL_QUERY_PARAM, mode)
  if (absolute) return parsed.href
  return `${parsed.pathname}${parsed.search}${parsed.hash}`
}

/** Boots `url` in Console mode (or `mode`) and waits for a ready shell prompt. */
export async function open(page: Page, url = '/', mode: ShellModeValue = ShellMode.Console) {
  await navigate(page, shellUrl(url, mode))
  await ready(page)
}

// Read the live module from the production page. No test globals or debug routes ship.
export interface Fixture extends Pick<
  Session,
  | 'attached'
  | 'confirmations'
  | 'geometry'
  | 'resize'
  | 'output'
  | 'onChange'
  | 'mirrors'
  | 'console'
  | 'openExtraTerminal'
  | 'firstShell'
  | 'resetHome'
  | 'close'
  | 'state'
  | 'checkpoint'
  | 'status'
  | 'listPrograms'
  | 'installProgram'
  | 'openWayland'
  | 'eraseWorkspace'
> {
  runtime: Runtime
  image: Pick<Provisioner, 'wait'>
  platform: ConstructorParameters<typeof Session>[0]
}

export function current(page: Page) {
  return page.evaluateHandle(async (source) => {
    const url = performance
      .getEntriesByType('resource')
      .find((entry) => new RegExp(source).test(entry.name))?.name
    if (!url) throw new Error('Session module did not load')
    const app = (await import(url)) as { session: Fixture }
    return app.session
  }, SESSION_MODULE.source)
}

/** Read lock and session state without triggering a session load or workspace acquisition. */
export async function workspaceAcquisitionState(page: Page): Promise<{
  readonly heldLocks: number
  readonly pendingLocks: number
  readonly attached: boolean
  readonly phase: Phase | null
  readonly bootId: number
}> {
  const { heldLocks, pendingLocks, hasSessionModule } = await page.evaluate(async (source) => {
    const locks = await navigator.locks.query()
    return {
      heldLocks: locks.held?.length ?? 0,
      pendingLocks: locks.pending?.length ?? 0,
      hasSessionModule: performance
        .getEntriesByType('resource')
        .some((entry) => new RegExp(source).test(entry.name)),
    }
  }, SESSION_MODULE.source)
  if (!hasSessionModule) {
    return { heldLocks, pendingLocks, attached: false, phase: null, bootId: 0 }
  }
  const handle = await current(page)
  const snapshot = await handle.evaluate((s) => ({
    attached: s.attached,
    phase: s.state.phase,
    bootId: s.state.bootId ?? 0,
  }))
  return { heldLocks, pendingLocks, ...snapshot }
}

/** Wait until a freshly opened page has loaded the session module that `current` reads. */
export async function loaded(page: Page) {
  await page.waitForFunction(
    (source) =>
      performance.getEntriesByType('resource').some((entry) => new RegExp(source).test(entry.name)),
    SESSION_MODULE.source,
    { timeout: BOOT_TIMEOUT_MS },
  )
}

/** Name of the directory with every volume, before the suffix of storage made since a clear. */
const DISKS_PREFIX = 'waffle-disks'

/** The OPFS directories that lead to the workspace's volume, read from a page of the site. */
export async function volumePath(page: Page): Promise<readonly string[]> {
  const disks = await page.evaluate(async (prefix) => {
    const root = await navigator.storage.getDirectory()
    for await (const name of root.keys()) if (name.startsWith(prefix)) return name
    throw new Error('The site has no storage')
  }, DISKS_PREFIX)
  return [disks, WORKSPACE]
}

export async function sessionState(page: Page) {
  const session = await current(page)
  return session.evaluate(({ state }) => ({
    phase: state.phase,
    wait: state.wait,
    bootId: state.bootId,
    message: state.message,
  }))
}

export async function waitForReboot(
  page: Page,
  previous: number | undefined,
  timeout = BOOT_TIMEOUT_MS,
) {
  if (previous === undefined) throw new Error('Missing boot ID before reboot')
  await expect
    .poll(
      async () => {
        const state = await sessionState(page)
        if (state.phase === Phase.Failed) throw new Error(state.message)
        return state
      },
      { timeout },
    )
    .toMatchObject({ phase: Phase.Ready, bootId: previous + 1 })
}

export async function phase(page: Page) {
  return (await sessionState(page)).phase
}

/** Following can precede both the grant and the first replay into the focused terminal. */
export async function mirrorReady(page: Page) {
  await expect(page.getByRole('status')).toHaveText('Following another tab · Terminal ready', {
    timeout: BOOT_TIMEOUT_MS,
  })
  expect(await phase(page)).toBe(Phase.Following)
}

/** Opens `url` in a second page of the leader's browser and waits until it follows the leader. */
export async function follower(leader: Page, url = '/') {
  const page = await leader.context().newPage()
  await navigate(page, url)
  await loaded(page)
  await expect.poll(() => phase(page), { timeout: 60_000 }).toBe(Phase.Following)
  return page
}

const INTERRUPT_TIMEOUT_MS = 10_000

function countWaits({ image }: Fixture, name: string) {
  const wait = image.wait.bind(image)
  const requests = { waiting: 0 }
  image.wait = async (units, ...args) => {
    const watched = units.some((unit) => unit.name === name)
    if (watched) requests.waiting++
    try {
      await wait(units, ...args)
    } finally {
      if (watched) requests.waiting--
    }
  }
  return requests
}

/** Confirm a live wait and the shell's foreground handoff before sending the one interrupt. */
export async function watchDownload(page: Page, program: string, shell: string) {
  const session = await current(page)
  const requests = await session.evaluateHandle(countWaits, program)
  const waiting = () => requests.evaluate(({ waiting }) => waiting)
  const foreground = () =>
    session.evaluate(async ({ runtime }, pid) => {
      const stat = async (id: string) => {
        const text = await runtime.filesystem.readText('/proc/' + id + '/stat')
        return text?.split(' ')
      }
      const [, , , , shellGroup, , , foregroundGroup] = (await stat(pid)) ?? []
      if (!foregroundGroup || foregroundGroup === shellGroup) return false
      const [, , , parent, group, , , terminalGroup] = (await stat(foregroundGroup)) ?? []
      return parent === pid && group === foregroundGroup && terminalGroup === group
    }, shell)
  return {
    waiting,
    async interrupt(prompt = /~ \$$/) {
      await expect.poll(async () => (await foreground()) && (await waiting()) === 1).toBe(true)
      await page.keyboard.press('Control+c')
      await expect
        .poll(async () => (await waiting()) === 0 && prompt.test(await screen(page)), {
          timeout: INTERRUPT_TIMEOUT_MS,
        })
        .toBe(true)
    },
  }
}

export function confirmBar(page: Page, id?: string) {
  const selector = id ? `[role="alertdialog"][data-confirm-id="${id}"]` : '[role="alertdialog"]'
  return page.locator(selector)
}

export async function reset(page: Page, confirm = true) {
  await page.keyboard.type('reset')
  await page.keyboard.press('Enter')
  const bar = confirmBar(page, 'reset-home')
  await expect(bar).toBeVisible({ timeout: 30_000 })
  await bar.locator(`[data-action="${confirm ? 'confirm' : 'cancel'}"]`).click()
  if (!confirm) {
    await expect(bar).toBeHidden()
    await expect.poll(() => screen(page)).toMatch(/~ \$$/)
  }
}

/** The halted banner is shown (and takes Enter); the terminal shows no prompt of its own. */
export async function halted(page: Page) {
  const banner = confirmBar(page, 'halted')
  await expect(banner).toBeVisible({ timeout: 30_000 })
  await expect(banner).toContainText(/System halted(?: \(CPU stopped\))?\./)
  await expectNoHostPrompt(page)
}

export async function expectNoHostPrompt(page: Page) {
  expect(await screen(page)).not.toMatch(HOST_PROMPT)
}

export async function closeSession(page: Page) {
  await page.keyboard.type('exit')
  await page.keyboard.press('Enter')
  await halted(page)
}

type PersistentOptions = NonNullable<Parameters<BrowserType['launchPersistentContext']>[1]>

/**
 * A home directory for one persistent context, where its engine needs one. Playwright's macOS
 * WebKit keeps OPFS under the user's home instead of the profile, so without its own home every
 * context of an origin shares one workspace, even across browsers that run at the same time.
 */
async function storageHome(browser: BrowserType): Promise<string | undefined> {
  if (process.platform !== 'darwin' || browser.name() !== 'webkit') return undefined
  return mkdtemp(join(process.env[RUN_DIR_ENV] ?? tmpdir(), 'h-'))
}

/**
 * Has Option+Shift type a Mac's characters on every page that says it is on a Mac, which one in
 * Playwright's WebKit always does. Playwright presses a PC's keys there too: Option+Shift+L comes
 * as `L`, which no Mac sends and which the page types in place of running a window shortcut.
 */
export async function typeLikeAMac(context: BrowserContext): Promise<void> {
  await context.addInitScript((typed) => {
    const { get } = Object.getOwnPropertyDescriptor(KeyboardEvent.prototype, 'key')!
    Object.defineProperty(KeyboardEvent.prototype, 'key', {
      configurable: true,
      get(this: KeyboardEvent): string {
        const key = get!.call(this) as string
        const mac = /mac/i.test(navigator.platform + navigator.userAgent)
        // An event that a test made itself has the key it was given.
        if (!mac || !this.isTrusted || !this.altKey || !this.shiftKey) return key
        return typed[this.code] ?? key
      },
    })
  }, US_OPTION_SHIFT)
}

const SEED_SETTLE_TIMEOUT_MS = 120_000
const warmContexts = new WeakSet<BrowserContext>()

export function isWarmContext(context: BrowserContext): boolean {
  return warmContexts.has(context)
}

async function hasPendingJournal(session: Fixture): Promise<boolean> {
  const root = await session.runtime.filesystem.root('/.waffle')
  const decoder = new TextDecoder()
  try {
    let found = false
    for await (const page of root.readdir('.')) {
      found = found || page.some((entry) => decoder.decode(entry.name) === 'pending')
    }
    return found
  } finally {
    await root.close()
  }
}

async function seedBoot(page: Page): Promise<void> {
  await open(page, '/', ShellMode.Console)
  const owner = await current(page)
  await expect
    .poll(() => owner.evaluate((s) => s.status()), { timeout: SEED_SETTLE_TIMEOUT_MS })
    .toMatchObject({ pending: 0, installed: TOTAL_PROGRAMS, failed: 0 })
  await expect
    .poll(() => owner.evaluate(hasPendingJournal), { timeout: SEED_SETTLE_TIMEOUT_MS })
    .toBe(false)
  await owner.evaluate((s) => s.close())
}

async function runPersistentContext(
  browser: BrowserType,
  profileDir: string,
  homeDir: string | undefined,
  options: PersistentOptions,
  warm: boolean,
  use: (context: BrowserContext) => Promise<void>,
): Promise<void> {
  const env = homeDir ? { env: { ...process.env, ...options.env, CFFIXED_USER_HOME: homeDir } } : {}
  const context = await browser.launchPersistentContext(profileDir, { ...options, ...env })
  if (warm) warmContexts.add(context)
  try {
    trackDocumentRoutes(context)
    await typeLikeAMac(context)
    await use(context)
  } finally {
    await context.close()
  }
}

/**
 * Runs `use` in a context with storage of its own on disk, then closes it. Playwright deletes the
 * profile on close; a storage home goes after that, or when the launch fails.
 */
export async function withPersistentContext(
  browser: BrowserType,
  options: PersistentOptions,
  use: (context: BrowserContext) => Promise<void>,
  profile: WorkspaceProfileValue = WorkspaceProfile.Cold,
): Promise<void> {
  if (profile === WorkspaceProfile.Warm && options.baseURL) {
    await withWarmProfile(browser, options.baseURL, seedBoot, ({ profileDir, homeDir }) =>
      runPersistentContext(browser, profileDir, homeDir, options, profileDir !== '', use),
    )
    return
  }
  const home = await storageHome(browser)
  try {
    await runPersistentContext(browser, '', home, options, false, use)
  } finally {
    // A closing browser's helper processes may still be writing, so retry as Playwright does.
    if (home) await rm(home, { recursive: true, force: true, maxRetries: 10 })
  }
}

// Exercise each engine’s disk-backed OPFS.
export const test = base.extend<{ workspaceProfile: WorkspaceProfileValue }>({
  workspaceProfile: [WorkspaceProfile.Warm, { option: true }],
  context: async (
    { browserName, playwright, baseURL, hasTouch, viewport, launchOptions, workspaceProfile },
    use,
    testInfo,
  ) => {
    if (
      workspaceProfile === WorkspaceProfile.Warm &&
      baseURL &&
      !isWarmSeedReady(browserName, baseURL)
    ) {
      testInfo.setTimeout(testInfo.timeout + SEED_TIMEOUT_MS)
    }
    await withPersistentContext(
      playwright[browserName],
      { ...launchOptions, baseURL, hasTouch, viewport },
      use,
      workspaceProfile,
    )
  },
})
