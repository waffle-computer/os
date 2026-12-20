import { expect, type Page } from '@playwright/test'
import { RecoveryBanner } from '../../src/ui/recovery'
import { ShellMode } from '../../src/wm'
import { command, submit } from './console'
import { openDesktop } from './desktop'
import { TERMINAL_WASM } from './early'
import { holdAsset, waitForAsset } from './held-asset'
import { navigate } from './navigation'
import { card, expectFront, openOn, openTerminals, PHONE } from './phone'
import { touchConsumer } from './prompt-consumer'
import { raw } from './raw'
import { SLOW_TAPS } from './touch'
import { setVisibility, Visibility } from './visibility'
import {
  confirmBar,
  current,
  mirrorReady,
  open,
  ready,
  screen,
  SESSION_MODULE,
  sessionState,
  shellUrl,
  test,
  waitForReboot,
} from './workspace'

test.use(PHONE)
test.use(SLOW_TAPS)

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const row = (page: Page) => page.getByRole('group', { name: 'Shortcuts' })
const modifier = (page: Page) => button(page, 'Modifier')

async function pendingConsole(page: Page) {
  await touchConsumer(page, ShellMode.Console)
  const wasm = await holdAsset(page, TERMINAL_WASM)
  await navigate(page, shellUrl('/', ShellMode.Console))
  await waitForAsset(page, wasm)
  return wasm
}

test('custom keys share the pre-console field and keep one Bash across row changes', async ({
  page,
}) => {
  const wasm = await pendingConsole(page)
  await page.keyboard.type('first=13')
  await button(page, 'Back').tap()
  await page.keyboard.type('2')
  await button(page, 'Return').tap()
  wasm.release()
  await ready(page)
  await command(page, 'echo $first', '123')
  const old = await button(page, 'Break').elementHandle()
  await modifier(page).tap()
  await expect(modifier(page)).toHaveAttribute('aria-pressed', 'true')
  await button(page, 'Swap keys').click()
  await expect(button(page, 'Ctrl')).toHaveAttribute('aria-pressed', 'false')
  await page.keyboard.type('echo ')
  await old!.evaluate((node) => (node as HTMLButtonElement).click())
  await page.keyboard.type('kept')
  await page.keyboard.press('Enter')
  await expect.poll(() => screen(page)).toContain('~ $ echo kept\nkept\n~ $')
  await button(page, 'Swap keys').click()
  await expect(modifier(page)).toHaveAttribute('aria-pressed', 'false')
  await page.keyboard.type('wd')
  await modifier(page).tap()
  await page.keyboard.press('a')
  await expect(modifier(page)).toHaveAttribute('aria-pressed', 'false')
  await page.keyboard.type('p')
  await button(page, 'Return').tap()
  await expect.poll(() => screen(page)).toContain('~ $ pwd\n/home/user\n~ $')
  await command(page, 'echo id-$first', 'id-123')
})

test('touch Ctrl belongs to one shell and the console takes the row above inert card pictures', async ({
  page,
}) => {
  await touchConsumer(page)
  await openDesktop(page)
  await command(page, 'v=one')
  const bounds = await row(page).boundingBox()
  expect(bounds!.height).toBe(52)
  await modifier(page).tap()
  await expect(modifier(page)).toHaveAttribute('aria-pressed', 'true')
  await openTerminals(page, 2)
  await expectFront(page, 'terminal-2')
  await ready(page)
  await expect(modifier(page)).toHaveAttribute('aria-pressed', 'false')
  await command(page, 'v=two')
  await openOn(page, 'terminal-1')
  await expect(row(page)).toBeHidden()
  const pictures = page.getByText('Return · Modifier · Back · Break · End · / · a', { exact: true })
  await expect(pictures.first()).toHaveJSProperty('inert', true)
  await page.keyboard.press('Alt+Shift+C')
  await expect(row(page)).toBeVisible()
  await expect(modifier(page)).toHaveAttribute('aria-pressed', 'false')
  await ready(page)
  await page.keyboard.type('do not run')
  await button(page, 'Break').tap()
  await expect.poll(() => screen(page)).toMatch(/do not run\^C\s+.*~ \$$/)
  await page.keyboard.press('Alt+Shift+C')
  await expect(row(page)).toBeHidden()
  await card(page, 'terminal-1').tap()
  await expectFront(page, 'terminal-1')
  await expect(modifier(page)).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('c')
  await expect.poll(() => screen(page)).toMatch(/\^C\s+.*~ \$$/)
  await expect(modifier(page)).toHaveAttribute('aria-pressed', 'false')
  await command(page, 'echo $v', 'one')
  expect(await row(page).boundingBox()).toEqual(bounds)
})

test('a Return pressed while loading still belongs to the same console on release', async ({
  page,
}) => {
  const wasm = await pendingConsole(page)
  await page.keyboard.type('echo held')
  await button(page, 'Return').hover()
  await page.mouse.down()
  wasm.release()
  await expect.poll(() => screen(page)).toMatch(/~ \$ echo held$/)
  await page.mouse.up()
  await expect.poll(() => screen(page)).toMatch(/echo held\nheld\n~ \$$/)
})

function endPointer(page: Page) {
  const end = button(page, 'End')
  return (type: string, pointerId: number, button = 0) =>
    end.evaluate(
      (node, args) => {
        const { type, pointerId, button } = args
        node.dispatchEvent(
          new PointerEvent(type, {
            pointerId,
            button,
            pointerType: pointerId === 1 ? 'mouse' : 'touch',
            detail: type === 'click' ? 1 : 0,
            bubbles: true,
            cancelable: true,
          }),
        )
      },
      { type, pointerId, button },
    )
}

async function pendingEnd(page: Page, press: 'held' | 'released') {
  const end = button(page, 'End')
  const original = await end.elementHandle()
  const send = endPointer(page)
  if (press === 'held') {
    await end.hover()
    await page.mouse.down()
  } else {
    await send('pointerdown', 8)
    await send('pointerup', 8)
  }
  return async () => {
    await ready(page)
    await raw(page)
    expect(await end.evaluate((node, old) => node === old, original)).toBe(true)
    if (press === 'held') await page.mouse.up()
    else await send('click', 8)
    await page.keyboard.type('x')
    await end.tap()
    await page.keyboard.type('y')
    await expect.poll(() => screen(page)).toMatch(/121$/)
    expect(await screen(page)).toMatch(/size \d+x\d+\s+120\s+004\s+121$/)
  }
}

async function pressDuringImport(page: Page, press: 'held' | 'released', fail: boolean) {
  await touchConsumer(page, ShellMode.Console)
  const requested = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await page.route(SESSION_MODULE, async (route) => {
    requested.resolve()
    await release.promise
    if (fail) await route.abort()
    else await route.continue()
  })
  try {
    await navigate(page, shellUrl('/', ShellMode.Console))
    await requested.promise
    return await pendingEnd(page, press)
  } finally {
    release.resolve()
  }
}

for (const press of ['held', 'released'] as const) {
  test(`a ${press} Ctrl-D cannot cross a console reboot`, async ({ page }) => {
    await touchConsumer(page, ShellMode.Console)
    await open(page)
    const { bootId } = await sessionState(page)
    const checkEnd = await pendingEnd(page, press)
    await submit(page, 'reboot')
    await waitForReboot(page, bootId)
    await checkEnd()
  })

  test(`Retry discards a ${press} Ctrl-D after a failed session import`, async ({ page }) => {
    const checkEnd = await pressDuringImport(page, press, true)
    await expect(button(page, 'Retry')).toBeVisible()
    await expect(confirmBar(page)).toBeFocused()
    await page.unroute(SESSION_MODULE)
    await page.keyboard.press('Enter')
    await checkEnd()
  })
}

test('entering Following discards a Ctrl-D awaiting its click before takeover', async ({
  page,
}) => {
  await open(page)
  const other = await page.context().newPage()
  const checkEnd = await pressDuringImport(other, 'released', false)
  await mirrorReady(other)
  await page.close()
  await checkEnd()
})

test('a replacement console grant drops the old Ctrl latch and pending touch', async ({ page }) => {
  await open(page)
  const other = await page.context().newPage()
  await touchConsumer(other, ShellMode.Console)
  await navigate(other, shellUrl('/', ShellMode.Console))
  await mirrorReady(other)
  await raw(page, other)
  const session = await current(other)
  const changed = await session.evaluateHandle((s) => {
    const before = s.mirrors!.console
    return () => Boolean(s.mirrors?.console && s.mirrors.console !== before)
  })
  const send = endPointer(other)
  await modifier(other).tap()
  await expect(modifier(other)).toHaveAttribute('aria-pressed', 'true')
  await send('pointerdown', 8)
  await send('pointerup', 8)
  await setVisibility(other, Visibility.Hidden)
  await expect(confirmBar(other, RecoveryBanner.Following)).toBeVisible()
  await setVisibility(other, Visibility.Visible)
  await mirrorReady(other)
  expect(await changed.evaluate((replaced) => replaced())).toBe(true)
  await expect(modifier(other)).toHaveAttribute('aria-pressed', 'false')
  await send('click', 8)
  await other.keyboard.type('x')
  await button(other, 'End').tap()
  await other.keyboard.type('y')
  await expect.poll(() => screen(page)).toMatch(/121$/)
  const output = (await screen(page)).split('RAW\n').at(-1)!
  expect(output.replaceAll(/size \d+x\d+\s*/g, '').trim()).toBe('120 004 121')
})

test('overlapping pointers cannot transfer a held end-of-file to the next terminal', async ({
  page,
}) => {
  await touchConsumer(page)
  await openDesktop(page)
  const end = button(page, 'End')
  const send = endPointer(page)
  await send('pointerdown', 8)
  await send('pointerdown', 1)
  await openTerminals(page, 2)
  await expectFront(page, 'terminal-2')
  await ready(page)
  await raw(page)
  await send('pointerdown', 7)
  await send('pointerup', 1)
  await send('click', 1)
  await page.keyboard.type('x')
  await send('pointerup', 7)
  await send('click', 7)
  await send('pointerdown', 1, 1)
  await send('pointerup', 1, 1)
  await send('pointerup', 8)
  await send('click', 1)
  await page.keyboard.type('y')
  await expect.poll(() => screen(page)).toMatch(/121$/)
  expect(await screen(page)).toMatch(/size \d+x\d+\s+120\s+004\s+121$/)
  await end.click()
  await page.keyboard.type('z')
  await expect.poll(() => screen(page)).toMatch(/122$/)
  expect(await screen(page)).toMatch(/size \d+x\d+\s+120\s+004\s+121\s+004\s+122$/)
})

test('custom printable keys send the supplied character during startup and in a raw guest', async ({
  page,
}) => {
  const wasm = await pendingConsole(page)
  const type = async () => {
    await button(page, '/').tap()
    await button(page, 'a').tap()
  }
  await page.keyboard.type('v=')
  await type()
  await button(page, 'Return').tap()
  wasm.release()
  await ready(page)
  await command(page, 'printf %s "$v" >/tmp/out')
  const session = await current(page)
  const early = await session.evaluate(async (s) => {
    const bytes = await s.runtime.filesystem.readFile('/tmp/out')
    return bytes && Array.from(bytes)
  })
  await raw(page)
  await type()
  await page.keyboard.type('x')
  await expect.poll(() => screen(page)).toMatch(/120$/)
  const live = await screen(page)
  expect({ early, live: live.split('\n').at(-1) }).toEqual({
    early: [47, 97],
    live: '047 097 120',
  })
})
