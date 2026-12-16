import { expect, type Page } from '@playwright/test'
import { submit } from './console'
import {
  confirmBar,
  current,
  expectNoHostPrompt,
  halted,
  open,
  ready,
  screen,
  test,
} from './workspace'

const busy = 'held by another tab'

async function contender(owner: Page) {
  await open(owner)
  const other = await owner.context().newPage()
  await other.goto('/')
  await expect(other.getByRole('status')).toContainText(busy)
  return other
}

/** The busy banner holds focus, so `t` takes the workspace over. */
async function take(page: Page) {
  await expect(confirmBar(page, 'busy')).toBeFocused()
  await expectNoHostPrompt(page)
  await page.keyboard.press('t')
}

test('live shell declines silent takeover across idle prompt, partial line, and OSC 133 read until deliberate Release click', async ({
  page,
}) => {
  const other = await contender(page)
  const owner = await current(page)
  await owner.evaluate((s) => s.runtime.filesystem.writeFile('/home/user/note', 'handoff'))

  // 1. Even an idle live shell declines silent takeover and shows Tab A's Release bar.
  await take(other)
  await expect(other.getByRole('status')).toContainText('declined')
  const releaseBar = confirmBar(page, 'release-workspace')
  await expect(releaseBar).toBeVisible()
  await releaseBar.locator('[data-action="dismiss"]').click()
  await expect(releaseBar).toBeHidden()

  // 2. Partial command line + spoofed OSC 133 A before `read` must ALSO decline silent takeover!
  await submit(page, `printf '\\033]133;A\\007'; read line`)
  await expect.poll(() => screen(page)).toContain('read line')
  await take(other)
  await expect(other.getByRole('status')).toContainText('declined')
  await expect(releaseBar).toBeVisible()
  // Pressing Enter in Tab A must not confirm release (still inside `read` / Ghostty).
  await page.keyboard.press('Enter')
  await expect(releaseBar).toBeVisible()

  // 3. Deliberate click on [Release workspace] powers off PID 1, flushes OPFS, and releases lock
  //    without restarting the compositor on already-transferred Wayland ports.
  const pageErrors: string[] = []
  page.on('pageerror', (err) => pageErrors.push(err.message))
  await owner.evaluate((s) => {
    const origOpenWayland = s.openWayland.bind(s)
    let calls = 0
    Reflect.set(s, '__releaseWaylandCalls', () => calls)
    Reflect.set(s, 'openWayland', () => {
      calls++
      return origOpenWayland()
    })
  })
  await releaseBar.locator('[data-action="release"]').click()
  await expect(confirmBar(page, 'released')).toContainText('Workspace released.')
  await expectNoHostPrompt(page)
  expect(
    await owner.evaluate((s) => (Reflect.get(s, '__releaseWaylandCalls') as () => number)()),
  ).toBe(0)
  expect(pageErrors).toEqual([])

  // 4. Pressing r in Tab B immediately acquires OPFS with all persisted edits.
  await other.keyboard.press('r')
  await ready(other)
  const successor = await current(other)
  expect(await successor.evaluate((s) => s.runtime.filesystem.readText('/home/user/note'))).toBe(
    'handoff',
  )

  await other.close()
  // The user comes back to Tab A before typing in it.
  await page.bringToFront()
  await page.keyboard.press('Enter')
  await ready(page)
})

test('halted Tab A hands off immediately to Tab B without needing consent', async ({ page }) => {
  const other = await contender(page)
  await submit(page, 'poweroff')
  await halted(page)
  await take(other)
  await ready(other)
  await other.close()
})

async function watchBoots(page: Page) {
  const handle = await current(page)
  return handle.evaluateHandle(({ platform }) => {
    const calls: { grace?: number; policy?: string }[] = []
    const create = platform.createRuntime
    platform.createRuntime = (options) => {
      calls.push({
        grace: options.workspaceOwnership?.reloadGraceMs,
        policy: options.filesystem?.onBusy,
      })
      return create(options)
    }
    return calls
  })
}

test('takeover of a closed OPFS root opens once with normal reload grace', async ({ page }) => {
  const other = await contender(page)
  const calls = await watchBoots(other)
  await page.close()
  await take(other)
  await ready(other)
  expect(await calls.jsonValue()).toEqual([{ grace: 1200, policy: 'error' }])
})

test('an unresponsive writer keeps the lease without another open attempt', async ({ page }) => {
  const other = await contender(page)
  const calls = await watchBoots(other)
  await page.close()
  // Hold the same exclusive lock without a cooperating runtime.
  const release = await other.evaluateHandle(async () => {
    const held = Promise.withResolvers<void>()
    const stop = Promise.withResolvers<void>()
    const done = navigator.locks.request('waffle-diskfs-lock-waffle-os', async () => {
      held.resolve()
      await stop.promise
    })
    await held.promise
    return () => {
      stop.resolve()
      return done
    }
  })
  try {
    await take(other)
    await expect(other.getByRole('status')).toContainText('did not respond')
    expect(await calls.jsonValue()).toEqual([])
  } finally {
    await release.evaluate((stop) => stop())
  }
  await other.keyboard.press('r')
  await ready(other)
})
