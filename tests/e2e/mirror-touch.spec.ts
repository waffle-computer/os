import { expect, type Page } from '@playwright/test'
import { ShellMode } from '../../src/shell-mode'
import { command, rendered } from './console'
import { openDesktop, openTerminalWindow, windowFrame } from './desktop'
import { softEdit, softType } from './early'
import { appPill, card, glass, PHONE, snapshot, visiblePart } from './phone'
import { raw } from './raw'
import { SLOW_TAPS } from './touch'
import { current, follower, mirrorReady, ready, screen, shellUrl, test } from './workspace'

test.use(PHONE)
test.use(SLOW_TAPS)

const next = (page: Page) => page.getByRole('button', { name: 'Next terminal', exact: true })

async function expectGrants(page: Page, count: number) {
  const session = await current(page)
  await expect.poll(() => session.evaluate((s) => s.mirrors?.extras.length)).toBe(count)
  await expect(page.locator('#console > .wos-terminal-mount')).toHaveCount(count)
  await expect(page.locator('#console textarea:visible')).toBeFocused()
  await expect(page.locator('.wos-wm')).toHaveCount(0)
}

async function softCommand(page: Page, text: string) {
  await rendered(page)
  await softType(page, text)
  await softEdit(page, 'insertLineBreak')
}

/** The visible shell and the one with keyboard focus must agree. */
async function selected(page: Page, name: string, marker: string) {
  await expect.poll(() => screen(page)).toContain(`\n${name}\n`)
  await mirrorReady(page)
  await expect(page.locator('#console textarea:visible')).toBeFocused()
  await softCommand(page, `echo ${marker}-$term`)
  await expect.poll(() => screen(page)).toContain(`\n${marker}-${name}\n\n~ ❯`)
}

test('Next terminal cycles by touch and keeps typing on a surviving shell after removal', async ({
  page,
}) => {
  test.setTimeout(180_000)
  // Use a wide Desktop for setup. Only the Console follower stays phone-sized.
  await page.setViewportSize({ width: 1280, height: 720 })
  const desktop = await openDesktop(page)
  await command(page, 'term=one; echo $term', 'one')
  await openTerminalWindow(page, desktop)
  await command(page, 'term=two; echo $term', 'two')
  await openTerminalWindow(page, desktop)
  await command(page, 'term=three; echo $term', 'three')

  const other = await follower(page, shellUrl('/', ShellMode.Console))
  await expectGrants(other, 3)
  await mirrorReady(other)
  const names = ['one', 'two', 'three']
  await expect.poll(() => screen(other)).toMatch(/\n(one|two|three)\n\n~ ❯$/)
  const text = await screen(other)
  const first = names.find((name) => text.includes(`\n${name}\n`))!
  const from = names.indexOf(first)
  const order = names.slice(from + 1).concat(names.slice(0, from + 1))
  await selected(other, first, 'first')
  for (const name of order) {
    await next(other).tap()
    await selected(other, name, 'cycle')
  }

  await softCommand(other, 'exit')
  await expectGrants(other, 2)
  await expect.poll(() => screen(other)).toMatch(/\ncycle-(one|two|three)\n\n~ ❯$/)
  const left = await screen(other)
  const active = names.find((name) => left.includes(`cycle-${name}`))!
  const survivor = names.find((name) => name !== active && name !== first)!
  await selected(other, active, 'fallback')
  await next(other).tap()
  await selected(other, survivor, 'after')
  await next(other).tap()
  await selected(other, active, 'again')
  await softCommand(other, 'exit')
  await expectGrants(other, 1)
  await expect(next(other)).toBeHidden()
  await selected(other, survivor, 'last')
  await expect.poll(async () => (await snapshot(page)).windowIds).toHaveLength(1)
})

test('the phone overview enables New terminal only after the follower takes over', async ({
  page,
}) => {
  test.setTimeout(180_000)
  await openDesktop(page)
  const leader = await current(page)
  expect(await leader.evaluate((s) => s.checkpoint())).toMatchObject({ ok: true })
  const other = await follower(page, shellUrl('/', ShellMode.Desktop))
  await mirrorReady(other)
  await expect(appPill(other)).toBeVisible()
  const create = glass(other).getByRole('button', { name: 'New terminal' })
  await appPill(other).tap()
  await expect(create).toBeDisabled()
  const point = await visiblePart(create)
  await other.touchscreen.tap(point.x, point.y)
  await rendered(other)
  await expect(glass(other)).toBeVisible()
  expect((await snapshot(other)).windowIds).toHaveLength(1)
  await page.close()
  await ready(other)
  await expect(glass(other)).toBeHidden()
  await appPill(other).tap()
  await expect(create).toBeEnabled()
  const enabled = await visiblePart(create)
  await other.touchscreen.tap(enabled.x, enabled.y)
  await expect.poll(async () => (await snapshot(other)).windowIds).toHaveLength(2)
  await expect(glass(other)).toBeHidden()
  await ready(other)
  await command(other, 'echo promoted', 'promoted')
})

test('removing a background terminal preserves the selected one’s armed Ctrl key', async ({
  page,
}) => {
  test.setTimeout(120_000)
  await page.setViewportSize({ width: 1280, height: 720 })
  const desktop = await openDesktop(page)
  await command(page, 'echo first-grant', 'first-grant')
  const other = await follower(page, shellUrl('/', ShellMode.Console))
  await mirrorReady(other)
  await openTerminalWindow(page, desktop)
  await expect(next(other)).toBeVisible()
  await expectGrants(other, 2)
  await expect.poll(() => screen(other)).toContain('\nfirst-grant\n\n~ ❯')
  await mirrorReady(other)
  // Start the guest from the follower so the first Ctrl+D does not also transfer the PTY size.
  await raw(page, other)
  const followerSession = await current(other)
  const { cols, rows } = await followerSession.evaluate((s) => s.geometry)
  const size = (await screen(other)).match(/size (\d+)x(\d+)$/)!
  expect([Number(size[1]), Number(size[2])]).toEqual([cols, rows])
  const ctrl = other.getByRole('button', { name: 'Ctrl', exact: true })
  await ctrl.tap()
  await expect(ctrl).toHaveAttribute('aria-pressed', 'true')
  await windowFrame(page, 'terminal-2').getByRole('button', { name: 'Close window' }).click()
  await expect(next(other)).toBeHidden()
  await mirrorReady(other)
  await rendered(other)
  const armed = await ctrl.getAttribute('aria-pressed')
  await softType(other, 'd')
  await expect.poll(() => screen(other)).toMatch(/(004|100)$/)
  expect([armed, (await screen(other)).split(/\s+/).at(-1)]).toEqual(['true', '004'])
  await expect(ctrl).toHaveAttribute('aria-pressed', 'false')
  await softType(other, 'd')
  await expect.poll(() => screen(other)).toMatch(/004 100$/)
})

for (const pick of [false, true]) {
  const action = pick ? 'selecting another card' : 'Escape'
  test(`the phone picker restores follower input after ${action}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 })
    const desktop = await openDesktop(page)
    await command(page, 'term=one; echo $term', 'one')
    await openTerminalWindow(page, desktop)
    await command(page, 'term=two; echo $term', 'two')
    const other = await follower(page, shellUrl('/', ShellMode.Desktop))
    await expect.poll(async () => (await snapshot(other)).windowIds).toHaveLength(2)
    await mirrorReady(other)
    const { focusedId, windowIds } = await snapshot(other)
    const target = pick ? windowIds.find((id) => id !== focusedId)! : focusedId!
    await expect.poll(() => screen(other)).toMatch(/\n(one|two)\n\n~ ❯$/)
    const first = (await screen(other)).includes('\none\n')
    const expected = first !== pick ? 'one' : 'two'
    await appPill(other).tap()
    await expect(card(other, focusedId!)).toBeFocused()
    if (pick) {
      const point = await visiblePart(card(other, target))
      await other.touchscreen.tap(point.x, point.y)
    } else await other.keyboard.press('Escape')
    await expect(glass(other)).toBeHidden()
    await expect.poll(async () => (await snapshot(other)).focusedId).toBe(target)
    await expect(windowFrame(other, target).locator('.ghostty-webgpu-input')).toBeFocused()
    await command(other, 'echo $term >>/tmp/pick')
    await command(other, 'cat /tmp/pick', expected)
  })
}
