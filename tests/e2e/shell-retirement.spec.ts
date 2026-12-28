import { expect, type Page } from '@playwright/test'
import { ShellMode } from '../../src/shell-mode'
import type { DesktopParts, ShellHost, ShellSlots } from '../../src/ui/host'
import { command, rendered } from './console'
import { FIRST_TERMINAL, openDesktop, windowFrame } from './desktop'
import { queueTerminals, TERMINAL_WASM } from './early'
import { navigate } from './navigation'
import { shellConsumer } from './prompt-consumer'
import { shellOptions } from './shell-options'
import { current, open, ready, shellUrl, test } from './workspace'

const detach = (page: Page) => page.getByRole('button', { name: 'Detach shell' }).click()
const attach = (page: Page) => page.getByRole('button', { name: 'Stock shell' }).click()

test('a retained answer called by blur cannot accept a retiring question', async ({ page }) => {
  await shellConsumer(page)
  await openDesktop(page)
  const session = await current(page)
  // Ask just the question. There is no guest command to act on the answer.
  const ask = () =>
    session.evaluate((s) => s.confirmations!.confirmReset(new AbortController().signal))
  const answer = ask()
  const button = page.getByRole('button', { name: 'Reset home' })
  await expect(button).toBeVisible()
  const calls = await button.evaluateHandle((el) => {
    const observed = { count: 0 }
    const control = el as HTMLButtonElement
    document.activeElement!.addEventListener(
      'blur',
      () => {
        observed.count++
        control.click()
      },
      { once: true },
    )
    return observed
  })
  await detach(page)
  expect(await calls.evaluate((o) => o.count)).toBe(1)
  expect(await answer).toBe(false)
  await attach(page)
  const fresh = ask()
  await button.click()
  expect(await fresh).toBe(true)
  await command(page, 'echo working', 'working')
})

test('a late terminal refusal leaves the outside editor in control', async ({ page }) => {
  await shellConsumer(page)
  await openDesktop(page)
  const terminals = await queueTerminals(page)
  const first = windowFrame(page, FIRST_TERMINAL)
  await first.locator('.wos-win-close').click()
  await expect(first).toHaveCount(0)
  await page.getByRole('button', { name: 'New terminal', exact: true }).click()
  await expect.poll(terminals.asked).toBe(1)
  await detach(page)
  await page.evaluate(() => {
    const input = document.createElement('input')
    input.setAttribute('aria-label', 'Editor')
    document.body.append(input)
    input.focus()
  })
  await attach(page)
  const editor = page.getByLabel('Editor')
  await expect(editor).toBeFocused()
  await terminals.refuse(0, 'Refused')
  await expect(first).toHaveCount(0)
  await page.keyboard.type('outside')
  expect(await editor.inputValue()).toBe('outside')
  const next = page.getByRole('button', { name: 'New terminal', exact: true })
  await next.click()
  await terminals.open(1)
  await ready(page)
  await windowFrame(page, 'terminal-3').locator('.wos-win-title').click()
  await command(page, 'echo deliberate', 'deliberate')
})

test('detached paint preserves the console grid without a guest resize', async ({ page }) => {
  await shellConsumer(page, ShellMode.Console)
  await open(page)
  await rendered(page)
  const session = await current(page)
  const observed = await session.evaluateHandle((s) => {
    const sizes: number[][] = []
    const resize = s.resize.bind(s)
    s.resize = (cols, rows) => {
      sizes.push([cols, rows])
      resize(cols, rows)
    }
    return { sizes, initial: s.geometry }
  })
  const initial = await observed.evaluate((o) => o.initial)
  await detach(page)
  await rendered(page)
  const during = await session.evaluate((s) => s.geometry)
  await attach(page)
  await rendered(page)
  expect(during).toEqual(initial)
  expect(await session.evaluate((s) => s.geometry)).toEqual(initial)
  expect(await observed.evaluate((o) => o.sizes)).toEqual([])

  // Verify that the observer is watching the live PTY when the grid really changes.
  const { width, height } = page.viewportSize()!
  await page.setViewportSize({ width: Math.floor(width / 2), height })
  await expect.poll(() => session.evaluate((s) => s.geometry.cols)).toBeLessThan(initial.cols)
  expect(await observed.evaluate((o) => o.sizes.length)).toBeGreaterThan(0)
})

test('a late failed terminal load cannot offer a restart after explicit shutdown', async ({
  page,
}) => {
  await shellConsumer(page)
  const release = Promise.withResolvers<void>()
  const requested = Promise.withResolvers<void>()
  await page.route(TERMINAL_WASM, async (route) => {
    requested.resolve()
    await release.promise
    await route.abort()
  })
  try {
    await navigate(page, shellUrl('/', ShellMode.Desktop))
    await requested.promise
    await page.getByRole('button', { name: 'Shut down' }).click()
  } finally {
    release.resolve()
  }
  await expect(page.getByText('Host stopped')).toBeVisible()
  await rendered(page)
  await expect(page.locator('#panic')).toBeHidden()
  await page.keyboard.press('Enter')
  await rendered(page)
  await expect(page.locator('#keys button, #terminal > *, .wos-wm')).toHaveCount(0)
})

function overlappingSlots(host: ShellHost<DesktopParts>, slots: ShellSlots, parts: DesktopParts) {
  const button = document.createElement('button')
  button.textContent = 'Check leaves'
  document.body.append(button)
  Object.assign(button.style, { position: 'fixed', zIndex: '10000' })
  const view = host.attach(slots, parts)
  function rejected(invalid: ShellSlots) {
    try {
      host.attach(invalid, parts).dispose()
      return false
    } catch {
      return true
    }
  }
  button.onclick = () => {
    view.dispose()
    const stage = document.getElementById('desktop-stage')!
    const container = document.createElement('div')
    const nested = document.createElement('span')
    container.append(nested)
    const invalid = [
      { touchKeys: slots.touchKeys, status: slots.touchKeys },
      { touchKeys: nested, status: container },
      { touchKeys: slots.touchKeys, status: stage },
      { touchKeys: stage, status: slots.status },
    ]
    button.textContent = 'Rejected ' + invalid.filter(rejected).length
    host.attach(slots, parts)
  }
}

test('overlapping leaves are rejected before they can remove any live mount', async ({ page }) => {
  await shellOptions(page, '', `{present: ${overlappingSlots.toString()}}`)
  await openDesktop(page)
  const terminal = windowFrame(page, FIRST_TERMINAL).locator('.ghostty-webgpu')
  const retained = await terminal.elementHandle()
  const button = page.getByRole('button', { name: 'Check leaves' })
  await button.click()
  expect(await page.getByText(/^Rejected /).textContent()).toBe('Rejected 4')
  expect(await terminal.evaluate((node, old) => node === old && node.isConnected, retained)).toBe(
    true,
  )
  await ready(page)
  await windowFrame(page, FIRST_TERMINAL).locator('.wos-win-title').click()
  await command(page, 'echo alive', 'alive')
})

test('a failed console load on an active page still offers retry', async ({ page }) => {
  await page.route(TERMINAL_WASM, (route) => route.abort())
  await navigate(page, shellUrl('/', ShellMode.Console))
  await expect(page.locator('#panic')).toContainText('Press Enter to retry.')
  await expect(page.locator('.wos-wm, #keys button, #terminal textarea')).toHaveCount(0)
})

test('a retained Close from blur cannot retire a live shell', async ({ page }) => {
  await shellConsumer(page)
  const desktop = await openDesktop(page)
  const first = windowFrame(page, FIRST_TERMINAL)
  await command(page, 'before=$$')
  const view = first.locator('.ghostty-webgpu')
  const old = await view.elementHandle()
  const button = first.getByRole('button', { name: 'Close window' })
  const calls = await button.evaluateHandle((control) => {
    const observed = { count: 0 }
    document.activeElement!.addEventListener(
      'blur',
      () => {
        observed.count++
        control.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }))
      },
      { once: true },
    )
    return observed
  })
  await detach(page)
  expect(await calls.evaluate((o) => o.count)).toBe(1)
  await attach(page)
  expect(await desktop.evaluate((d) => d.desktopSnapshot().windowIds)).toEqual([FIRST_TERMINAL])
  expect(await view.evaluate((node, original) => node === original && node.isConnected, old)).toBe(
    true,
  )
  await command(page, '[ "$$" = "$before" ] && echo same', 'same')
  await button.click()
  await expect(first).toHaveCount(0)
})
