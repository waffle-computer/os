import { expect, type Locator, type Page } from '@playwright/test'
import { ShellMode } from '../../src/shell-mode'
import { current } from './workspace'

const INDICATORS = [
  '.desktop-boot',
  '.boot-status-row',
  '.wos-tui-loader',
  '.boot-spinner',
  '.boot-track',
  'progress',
  '[role="progressbar"]',
].join(', ')

/** Start with the real selector mounted. Check between holds too, including the first status write. */
export async function watchConsoleHandoff(page: Page) {
  const watch = await page.evaluateHandle((indicators) => {
    const firmware = document.getElementById('bootloader')!
    const selector = firmware.querySelector('.boot-list') ?? firmware.querySelector('.boot-frame')!
    const status = document.getElementById('boot-progress')!
    const leaks = new Set<string>()
    function inspectNotice(notice: HTMLElement | null) {
      if (!notice?.textContent) return
      const style = getComputedStyle(notice)
      if (style.clipPath !== 'inset(50%)' || style.width !== '1px' || style.height !== '1px')
        leaks.add(notice.textContent)
    }
    function inspect() {
      const extra = document.querySelector(indicators)
      if (extra) leaks.add(extra.tagName + '.' + extra.className)
      if (!firmware.hidden && !firmware.contains(selector)) leaks.add('Selector replaced')
      inspectNotice(firmware.querySelector('.boot-status'))
      inspectNotice(status)
    }
    const observer = new MutationObserver(inspect)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributeFilter: ['class', 'hidden', 'data-shell', 'data-booting'],
    })
    let frame = requestAnimationFrame(checkFrame)
    function checkFrame() {
      inspect()
      frame = requestAnimationFrame(checkFrame)
    }
    inspect()
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      inspect()
      return Array.from(leaks)
    }
  }, INDICATORS)
  return async () => expect(await watch.evaluate((stop) => stop())).toEqual([])
}

async function expectClipped(status: Locator, message: string) {
  await expect(status).toHaveText(message)
  await expect(status).toHaveAttribute('aria-live', 'polite')
  const exposed = await status.evaluate(
    (node) =>
      node.getClientRects().length > 0 && !node.closest('[hidden], [inert], [aria-hidden="true"]'),
  )
  expect(exposed).toBe(true)
  await expect(status).toHaveClass(/\bsr-only\b/)
  await expect(status).toHaveCSS('visibility', 'visible')
  await expect(status).toHaveCSS('position', 'absolute')
  await expect(status).toHaveCSS('clip-path', 'inset(50%)')
  await expect(status).toHaveCSS('width', '1px')
  await expect(status).toHaveCSS('height', '1px')
  await expect(status).toHaveCSS('overflow', 'hidden')
  await expect(status).toHaveCSS('margin-top', '0px')
}

export async function expectInitialPost(page: Page) {
  const boot = page.locator('#bootloader')
  await expect(boot).toHaveAttribute('data-boot-state', 'post')
  await expectClipped(boot.locator('.boot-note'), 'Loading Waffle OS…')
  const interrupt = boot.getByRole('button', { name: /F2.*Boot menu/i })
  await expect(interrupt).toBeVisible()
  await expect(interrupt).toBeEnabled()
}

export async function expectConsoleAnnouncement(page: Page, { inline = false } = {}) {
  const notice = page.locator(inline ? '#bootloader .boot-note' : '#bootloader .boot-status')
  await expectClipped(notice, inline ? 'Loading Console…' : 'Starting /dev/console...')
  await expect(notice.locator('*')).toHaveCount(0)
  await expect(page.locator(INDICATORS)).toHaveCount(0)
}

export async function expectFrozenConsoleMenu(page: Page) {
  const firmware = page.locator('#bootloader')
  await expect(firmware).toHaveAttribute('data-boot-state', 'menu')
  await expect(firmware).toHaveAttribute('data-boot-view', 'root')
  await expect(firmware).toHaveAttribute('data-boot-busy', 'true')
  await expect(firmware.locator('[data-boot-trigger]')).toHaveCount(0)
  const menu = firmware.getByRole('group', { name: /select boot target/i })
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('button')).toHaveCount(4)
  await expect(menu.locator('button:disabled')).toHaveCount(4)
  const selected = menu.getByRole('button', { name: /Boot Console/ })
  await expect(selected).toHaveAttribute('data-selected', 'true')
  await expect(selected).toBeDisabled()
  await expect(selected).toHaveCSS('cursor', 'default')
  await expectConsoleAnnouncement(page)
  await expect(page.locator('main')).not.toHaveAttribute('data-shell')
  await expect(page.locator('#panic')).toBeHidden()
}

/** Pause the actual reset session's close before firmware navigates to the next document. */
export async function chooseConsoleAfterReset(page: Page) {
  const session = await current(page)
  const gate = await session.evaluateHandle((owner) => {
    const close = owner.close.bind(owner)
    const resume = Promise.withResolvers<void>()
    owner.close = async () => {
      owner.close = close
      await resume.promise
      return close()
    }
    return resume.resolve
  })
  const expectClean = await watchConsoleHandoff(page)
  const firmware = page.locator('#bootloader')
  try {
    await firmware.getByRole('button', { name: 'Boot Console', exact: true }).click()
    await expect(firmware).toHaveAttribute('data-boot-busy', 'true')
    await expect(firmware.getByRole('heading')).toHaveText('WORKSPACE READY')
    await expect(firmware).toContainText('OK: /home/user reset.')
    await expect(firmware.locator('button:disabled')).toHaveText([
      'Boot Desktop',
      'Boot Console',
      'Back to menu',
    ])
    await expectConsoleAnnouncement(page)
    await expectClean()
  } finally {
    await gate.evaluate((resume) => resume())
  }
  await page.waitForURL((url) => !url.searchParams.has('boot'))
}

export async function expectQuietConsole(page: Page, message: string) {
  await expect(page.locator('main')).toHaveAttribute('data-shell', ShellMode.Console)
  await expect(
    page.locator('#bootloader, #panic, .wos-confirm-bar').filter({ visible: true }),
  ).toHaveCount(0)
  await expect(page.locator('.boot-frame, .wos-system-log, ' + INDICATORS)).toHaveCount(0)
  const progress = page.getByRole('status')
  await expect(progress).toHaveCount(1)
  await expect(progress).toHaveAttribute('id', 'boot-progress')
  await expect(progress).toHaveAttribute('data-booting', '')
  await expectClipped(progress, message)
  await expect(page.locator('#terminal textarea:focus')).toHaveCount(1)
}

/** The page controller cannot read the VT until the session import finishes. Check the paint. */
export async function expectBlankConsole(page: Page) {
  const png = (await page.screenshot({ scale: 'css' })).toString('base64')
  const ink = await page.evaluate(async (data) => {
    const image = new Image()
    image.src = 'data:image/png;base64,' + data
    await image.decode()
    const { width, height } = image
    const ctx = new OffscreenCanvas(width, height).getContext('2d')!
    ctx.drawImage(image, 0, 0)
    // Ghostty may paint a cursor at the origin and a scrollbar on the right.
    const area = ctx.getImageData(0, 0, width - 24, height)
    for (let i = 0; i < area.data.length; i += 4) {
      const x = (i / 4) % area.width
      const y = Math.floor(i / 4 / area.width)
      if (x < 32 && y < 40) continue
      if (Math.max(area.data[i]!, area.data[i + 1]!, area.data[i + 2]!) > 64) return { x, y }
    }
    return null
  }, png)
  expect(ink).toBeNull()
}
