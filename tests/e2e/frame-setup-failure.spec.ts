import { expect } from '@playwright/test'
import type { ShellHost, DesktopParts, ShellSlots } from '../../src/ui/host'
import { command } from './console'
import { FIRST_TERMINAL, loadDesktopModule, windowFrame } from './desktop'
import { navigate } from './navigation'
import { shellOptions } from './shell-options'
import { BOOT_TIMEOUT_MS, ready, screen, test } from './workspace'

function present(
  retire: boolean,
  throwOnUpdate: boolean,
  host: ShellHost<DesktopParts>,
  slots: ShellSlots,
  parts: DesktopParts,
) {
  const retry = document.createElement('button')
  retry.textContent = 'Retry frame'
  function fail(signal: AbortSignal): never {
    if (retire && !retried) {
      first.dispose()
      signal.throwIfAborted()
    }
    throw new Error('Frame setup failed')
  }
  const broken: DesktopParts = {
    ...parts,
    frame({ bar, signal }) {
      bar.append('Partial frame')
      signal.addEventListener('abort', () => document.body.append(retry))
      if (!throwOnUpdate) fail(signal)
      return { update: fail.bind(null, signal), dispose() {} }
    },
  }
  let retried = false
  const first = host.attach(slots, broken)
  retry.onclick = () => {
    retried = true
    try {
      host.attach(slots, broken)
    } catch (error) {
      retry.textContent = String(error)
    }
    // A late failure gets the page’s retry. An intentionally retired frame needs our own.
    if (!retire) return
    host.attach(slots, parts)
    first.dispose()
  }
}

test.use({ viewport: { width: 1600, height: 1100 } })

for (const stage of ['build', 'update', 'retired build', 'retired update']) {
  const retire = stage.startsWith('retired')
  test(`a failed first frame ${stage} releases its presentation while Terminal 1 starts`, async ({
    page,
  }) => {
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await shellOptions(
      page,
      '',
      `{ present: (${present.toString()}).bind(null, ${retire}, ${stage.endsWith('update')}) }`,
    )
    await navigate(page, '/')
    const retry = page.getByRole('button', { name: 'Retry frame' })
    await expect(retry).toBeAttached({ timeout: BOOT_TIMEOUT_MS })
    await expect(page.locator('#desktop-stage')).toHaveJSProperty('inert', true)
    await expect(page.locator('#keys button')).toHaveCount(0)
    await expect(page.getByRole('status')).toBeEmpty()
    await expect(page.getByText('Partial frame')).toHaveCount(0)
    const frame = windowFrame(page, FIRST_TERMINAL)
    await expect.poll(async () => errors[0] ?? (await frame.locator('canvas').count())).toBe(1)
    await expect.poll(() => screen(page), { timeout: BOOT_TIMEOUT_MS }).toMatch(/~\n❯$/)
    const field = await frame.locator('textarea').elementHandle()

    await retry.evaluate((button: HTMLButtonElement) => button.click())
    await expect(page.getByRole('button', { name: 'Error: Frame setup failed' })).toBeAttached()
    const panic = page.locator('#panic')
    if (!retire) {
      const recover = panic.getByRole('button', { name: 'Retry desktop', exact: true })
      await expect(recover).toBeFocused()
      expect((await panic.textContent())!.match(/Frame setup failed/g)).toHaveLength(1)
      await recover.click()
    }
    await ready(page)
    await expect(panic).toBeHidden()
    await expect(page.locator('#keys[data-wos-touch]')).toHaveCount(1)
    await expect(page.locator('#keys button')).toHaveCount(0)
    await expect(frame.locator('textarea')).toBeFocused()
    expect(await field!.evaluate((node) => node === document.activeElement)).toBe(true)
    await command(page, 'echo recovered', 'recovered')
    const desktop = await loadDesktopModule(page)
    expect(await desktop.evaluate((d) => d.desktopSnapshot().windowIds)).toEqual([FIRST_TERMINAL])
    const log = page.locator('.wos-system-log')
    await expect(log).toContainText('waffle init: kernel')
    await expect(log).not.toContainText(/AbortError|Frame setup failed/)
    expect(errors).toEqual([])
  })
}
