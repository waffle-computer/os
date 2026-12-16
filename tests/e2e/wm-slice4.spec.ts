import { expect, type Page } from '@playwright/test'
import {
  command,
  installBinary,
  runShellCapture,
  sampleCanvasPixel,
  screen,
  submit,
} from './console'
import { buildWaylandShmGuestWasm } from './wayland-client'
import { FIRST_TERMINAL, loadDesktopModule, openDesktop, windowFrame } from './desktop'
import { buildWaylandInteractiveGuestWasm } from './wayland-interactive'
import { current, halted, test } from './workspace'

const COPY_READY = '.wos-top-bar [data-action="confirm-clipboard"]'
const layoutButton = (layout: string) =>
  `.wos-top-bar [data-action="layout"][data-layout="${layout}"]`

test('live WM swaps during active IME & resize preserve focus, pixels, cursor hotspot, scrollback, popups and clipboard', async ({
  page,
}) => {
  const desktopApi = await openDesktop(page)

  // Produce terminal scrollback content that must survive WM swaps untouched.
  await command(page, 'echo SCROLLBACK_ALPHA', 'SCROLLBACK_ALPHA')
  await command(page, 'echo SCROLLBACK_BETA', 'SCROLLBACK_BETA')

  // Launch real interactive Wayland guest (keymap FD, cursor hotspot, popup, text-input-v3, selection).
  const guestBytes = await buildWaylandInteractiveGuestWasm()
  await installBinary(page, '/home/user/wl-interactive', guestBytes)
  await submit(page, './wl-interactive')

  const win = page.locator('.wayland-window').first()
  await expect(win).toBeVisible()
  await expect(win.locator('.wayland-title')).toHaveText('waffle-interactive')

  // Verify real XKB v1 keymap FD was delivered over SCM_RIGHTS to the guest.
  await expect.poll(() => screen(page)).toContain('KEYMAP_OK')

  // Verify live green pixels on main surface AND popup mounted in overlay outside window clipping.
  await expect
    .poll(() => sampleCanvasPixel(page, '.wayland-window .wayland-canvas', 16, 16))
    .toEqual([0x10, 0xd0, 0x40, 0xff])
  const popup = page.locator('.wos-popup-layer .wayland-popup').first()
  await expect(popup).toBeVisible()
  await expect
    .poll(() => sampleCanvasPixel(page, '.wos-popup-layer .wayland-popup .wayland-canvas', 8, 8))
    .toEqual([0x10, 0xd0, 0x40, 0xff])

  // Hover Wayland surface -> guest sets 16x16 custom cursor with hotspot (5, 7).
  const canvasBox = (await win.locator('.wayland-canvas').boundingBox())!
  await page.mouse.move(canvasBox.x + 16, canvasBox.y + 16)
  await expect
    .poll(() => desktopApi.evaluate((d) => d.desktopSnapshot().cursorCss))
    .toMatch(/^url\("blob:.*"\) 5 7, auto$/)
  expect(await desktopApi.evaluate((d) => d.desktopSnapshot().cursorHotspot)).toEqual({
    x: 5,
    y: 7,
  })

  // Dismiss popup cleanly via Escape.
  await page.keyboard.press('Escape')
  await expect(page.locator('.wos-popup-layer .wayland-popup')).toHaveCount(0)

  // Verify zwp_text_input_v3 enabled and focused the persistent IME textarea.
  await expect.poll(() => desktopApi.evaluate((d) => d.desktopSnapshot().imeEnabled)).toBe(true)

  // Regression P1-3: pressing and holding a real physical printable key ('x') through repeats
  // delivers a single wl_keyboard.key press and zero zwp_text_input_v3.commit_string("x") commits.
  await page.keyboard.down('x')
  await page.keyboard.down('x')
  await page.keyboard.down('x')
  await page.keyboard.up('x')
  await expect.poll(() => screen(page)).toContain('KEY_EVDEV_45')
  const afterPhysicalKey = await screen(page)
  expect(afterPhysicalKey.split('KEY_EVDEV_45').length - 1).toBe(1)
  expect(afterPhysicalKey).not.toContain('IME_COMMIT:x')

  // Record exact DOM identities before swapping WMs during active IME composition + resize.
  await page.evaluate(() => {
    const ime = document.querySelector<HTMLTextAreaElement>('.wos-ime-input')!
    const canvas = document.querySelector<HTMLCanvasElement>('.wayland-window .wayland-canvas')!
    const term = document.querySelector<HTMLElement>('[data-terminal-id="terminal-1"]')!
    ime.dataset.imeToken = 'same-ime'
    canvas.dataset.canvasToken = 'same-canvas'
    term.dataset.termToken = 'same-term'
    ime.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }))
    ime.dispatchEvent(new CompositionEvent('compositionupdate', { data: 'にほ' }))
  })

  // Live swap: Floating -> Scrolling (Niri) -> Tiling (Hyprland) -> Floating while composing + viewport resize!
  await desktopApi.evaluate((d) => d.setLayoutMode('scrolling'))
  await expect(page.locator('.wos-wm-scrolling')).toBeVisible()
  await page.setViewportSize({ width: 1120, height: 680 })
  await desktopApi.evaluate((d) => d.setLayoutMode('tiling'))
  await expect(page.locator('.wos-wm-tiling')).toBeVisible()
  await desktopApi.evaluate((d) => d.setLayoutMode('floating'))
  await expect(page.locator('.wos-wm-floating')).toBeVisible()

  // Assert stable focus, exact mount/canvas/IME identity, cursor hotspot, and pixels across all swaps.
  const identityCheck = await page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null
    const canvas = document.querySelector<HTMLCanvasElement>('.wayland-window .wayland-canvas')
    const term = document.querySelector<HTMLElement>('[data-terminal-id="terminal-1"]')
    return {
      activeToken: active?.dataset.imeToken ?? null,
      canvasToken: canvas?.dataset.canvasToken ?? null,
      termToken: term?.dataset.termToken ?? null,
    }
  })
  expect(identityCheck).toEqual({
    activeToken: 'same-ime',
    canvasToken: 'same-canvas',
    termToken: 'same-term',
  })
  expect(await desktopApi.evaluate((d) => d.desktopSnapshot().cursorHotspot)).toEqual({
    x: 5,
    y: 7,
  })
  expect(await sampleCanvasPixel(page, '.wayland-window .wayland-canvas', 16, 16)).toEqual([
    0x10, 0xd0, 0x40, 0xff,
  ])

  // Complete IME composition after swaps -> guest receives UTF-8 commit_string and prints it!
  await page.evaluate(() => {
    const ime = document.querySelector<HTMLTextAreaElement>('.wos-ime-input')!
    ime.dispatchEvent(new CompositionEvent('compositionend', { data: '日本' }))
  })
  await expect.poll(() => screen(page)).toContain('IME_COMMIT:日本')

  // Test clipboard export: first with gesture denial (NotAllowedError), then permitted write.
  const deniedResult = await desktopApi.evaluate((d) =>
    d.exportClipboard(async () => {
      throw new DOMException('Write permission denied', 'NotAllowedError')
    }),
  )
  expect(deniedResult).toMatchObject({ ok: false, denied: true, text: 'GUEST_CLIP_PAYLOAD' })
  await expect(page.locator(COPY_READY)).toBeVisible()

  const okResult = await desktopApi.evaluate(async (d) => {
    let captured = ''
    const res = await d.exportClipboard(async (text) => {
      captured = text
    })
    return { res, captured }
  })
  expect(okResult.res).toMatchObject({ ok: true, text: 'GUEST_CLIP_PAYLOAD' })
  expect(okResult.captured).toBe('GUEST_CLIP_PAYLOAD')
  await expect(page.locator(COPY_READY)).toBeHidden()

  // Regression P1-B: unmapped soft-keyboard / emoji / dictation text commits once via IME.
  await page.evaluate(() => {
    const ime = document.querySelector<HTMLTextAreaElement>('.wos-ime-input')!
    ime.focus()
    ime.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Unidentified',
        code: '',
        bubbles: true,
        cancelable: true,
      }),
    )
    ime.value = '📱'
    ime.dispatchEvent(
      new InputEvent('input', { inputType: 'insertText', data: '📱', bubbles: true }),
    )
  })
  await expect.poll(() => screen(page)).toContain('IME_COMMIT:📱')
  expect((await screen(page)).split('IME_COMMIT:📱').length - 1).toBe(1)

  // Regression P1-A: Ctrl+V keeps browser default (so paste fires), imports host clipboard BEFORE
  // delivering KeyV to the Wayland guest, and the guest receives both Ctrl+V and the pasted bytes.
  const ctrlVDefaultPrevented = await page.evaluate(() => {
    const target = document.activeElement ?? document.body
    target.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Control',
        code: 'ControlLeft',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    )
    const vDown = new KeyboardEvent('keydown', {
      key: 'v',
      code: 'KeyV',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    target.dispatchEvent(vDown)
    const data = new DataTransfer()
    data.setData('text/plain', 'PASTED_VIA_CTRL_V')
    const pasteEv = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(pasteEv, 'clipboardData', { value: data })
    target.dispatchEvent(pasteEv)
    target.dispatchEvent(
      new KeyboardEvent('keyup', {
        key: 'v',
        code: 'KeyV',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    )
    target.dispatchEvent(
      new KeyboardEvent('keyup', {
        key: 'Control',
        code: 'ControlLeft',
        ctrlKey: false,
        bubbles: true,
        cancelable: true,
      }),
    )
    return vDown.defaultPrevented
  })
  expect(ctrlVDefaultPrevented).toBe(false)
  await expect.poll(() => screen(page)).toContain('CTRL_V_OK')
  await expect.poll(() => screen(page)).toContain('PASTE_RX:PASTED_VIA_CTRL_V')

  // Close Wayland window and assert terminal scrollback and grid remain intact.
  await win.locator('.wayland-close').click()
  await expect(page.locator('.wayland-window')).toHaveCount(0)
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
  const afterClose = await screen(page)
  expect(afterClose).toContain('SCROLLBACK_ALPHA')
  expect(afterClose).toContain('SCROLLBACK_BETA')
  await command(page, 'pwd', '/home/user')
})

async function waitTerminalReady(
  page: Page,
  desktopApi: Awaited<ReturnType<typeof loadDesktopModule>>,
  expectedCount: number,
): Promise<void> {
  await expect
    .poll(() => desktopApi.evaluate((d) => d.desktopSnapshot().windowIds.length))
    .toBe(expectedCount)
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/~ \$$/)
}

test('EOF closes only one terminal when a sibling lives while explicit poweroff halts the whole session', async ({
  page,
}) => {
  const desktopApi = await openDesktop(page)
  await command(page, 'echo TERM1_MARKER', 'TERM1_MARKER')
  await command(page, 'echo $$ > /tmp/tty1.pid')

  // Open a second terminal via Alt+Shift+Enter WM chord (shared PID 1 /proc tree, independent PTY).
  await page.keyboard.press('Alt+Shift+Enter')
  await waitTerminalReady(page, desktopApi, 2)

  // Verify terminal-2 observes terminal-1's live bash PID in the shared /proc tree (not just text).
  const procCheck = await runShellCapture(
    page,
    'pid=$(cat /tmp/tty1.pid); test "$pid" != "$$" && test -d "/proc/$pid" && grep -E "^(Name|Pid):" "/proc/$pid/status"',
  )
  expect(procCheck.code).toBe(0)
  expect(procCheck.stdout).toMatch(/^Name:\s+bash$/m)
  expect(procCheck.stdout).toMatch(/^Pid:\s+\d+$/m)
  await command(page, 'echo TERM2_MARKER', 'TERM2_MARKER')

  // Clicking the title bar of an already-focused terminal (even right after a top bar press)
  // and switching via another terminal's title bar must keep keyboard input live. Focus raises
  // a floating window over its cascade, so the titles are switched while tiled side by side.
  await page.locator(layoutButton('tiling')).click()
  await page.locator('.wos-win[data-window-id="terminal-2"] .wos-win-title').click()
  await command(page, 'echo TITLEBAR_AFTER_TOOLBAR', 'TITLEBAR_AFTER_TOOLBAR')
  await page.locator('.wos-win[data-window-id="terminal-2"] .wos-win-title').click()
  await command(page, 'echo TITLEBAR_SAME_FOCUS', 'TITLEBAR_SAME_FOCUS')
  await page.locator('.wos-win[data-window-id="terminal-1"] .wos-win-title').click()
  await expect
    .poll(() => desktopApi.evaluate((d) => d.desktopSnapshot().focusedId))
    .toBe('terminal-1')
  await command(page, 'echo TITLEBAR_SWITCH_FOCUS', 'TITLEBAR_SWITCH_FOCUS')
  await page.locator('.wos-win[data-window-id="terminal-2"] .wos-win-title').click()
  await expect
    .poll(() => desktopApi.evaluate((d) => d.desktopSnapshot().focusedId))
    .toBe('terminal-2')
  await command(page, 'echo TITLEBAR_BACK_TO_TERM2', 'TITLEBAR_BACK_TO_TERM2')

  // Touch tap on an unfocused terminal canvas must defer focus until pointerup and sync WM focus.
  const touchSwitch = await page.evaluate(() => {
    const win1 = document.querySelector<HTMLElement>('.wos-win[data-window-id="terminal-1"]')!
    const canvas1 = win1.querySelector<HTMLCanvasElement>('.ghostty-webgpu-canvas')!
    const textarea1 = win1.querySelector<HTMLTextAreaElement>('.ghostty-webgpu-input')!
    const box = canvas1.getBoundingClientRect()
    const init = {
      bubbles: true,
      cancelable: true,
      pointerId: 31,
      pointerType: 'touch',
      isPrimary: true,
      clientX: box.left + box.width / 2,
      clientY: box.top + box.height / 2,
    }
    canvas1.dispatchEvent(new PointerEvent('pointerdown', { ...init, buttons: 1 }))
    const focusedOnDown = document.activeElement === textarea1
    canvas1.dispatchEvent(new PointerEvent('pointerup', { ...init, buttons: 0 }))
    const focusedOnUp = document.activeElement === textarea1
    return { focusedOnDown, focusedOnUp }
  })
  expect(touchSwitch).toEqual({ focusedOnDown: false, focusedOnUp: true })
  await expect
    .poll(() => desktopApi.evaluate((d) => d.desktopSnapshot().focusedId))
    .toBe('terminal-1')
  await submit(page, 'echo TOUCH_SWITCH_OK')
  await expect.poll(() => screen(page)).toMatch(/TOUCH_SWITCH_OK\n~ \$$/)
  await page.locator('.wos-win[data-window-id="terminal-2"] .wos-win-title').click()
  await expect
    .poll(() => desktopApi.evaluate((d) => d.desktopSnapshot().focusedId))
    .toBe('terminal-2')
  await page.locator(layoutButton('floating')).click()
  expect(await desktopApi.evaluate((d) => d.desktopSnapshot().focusedId)).toBe('terminal-2')

  // Regression P1-1: focus Terminal 1 via Alt+Shift+H, exit it while Terminal 2 is alive, then run
  // a job in Terminal 2 and assert Terminal 1 does NOT respawn or steal focus.
  await page.keyboard.press('Alt+Shift+H')
  await expect
    .poll(() => desktopApi.evaluate((d) => d.desktopSnapshot().focusedId))
    .toBe('terminal-1')
  await submit(page, 'exit')
  await expect
    .poll(() => desktopApi.evaluate((d) => d.desktopSnapshot().windowIds))
    .toEqual(['terminal-2'])
  // Regression P1-3: saving after Terminal 1 exited must not resurrect it or steal focus.
  await command(page, 'save', 'Synced /home/user to OPFS')
  expect(await desktopApi.evaluate((d) => d.desktopSnapshot())).toMatchObject({
    windowIds: ['terminal-2'],
    focusedId: 'terminal-2',
  })
  await command(page, 'echo AFTER_TTY1_EXIT', 'AFTER_TTY1_EXIT')
  expect(await desktopApi.evaluate((d) => d.desktopSnapshot().windowIds)).toEqual(['terminal-2'])

  // Open a third terminal and verify Ctrl-D (EOF) closes ONLY it, leaving Terminal 2 alive.
  await desktopApi.evaluate((d) => d.openNewTerminal())
  await waitTerminalReady(page, desktopApi, 2)
  await page.keyboard.press('Control+d')
  await expect
    .poll(() => desktopApi.evaluate((d) => d.desktopSnapshot().windowIds))
    .toEqual(['terminal-2'])
  expect(await screen(page)).toContain('AFTER_TTY1_EXIT')

  // Open a fourth terminal running a SIGHUP-ignoring noisy child; WM close finishes cleanly and reaps its PID.
  const noisyId = await desktopApi.evaluate((d) => d.openNewTerminal())
  expect(noisyId).not.toBeNull()
  await waitTerminalReady(page, desktopApi, 2)
  await submit(page, `echo $$ > /tmp/noisy.pid; trap '' HUP; while true; do echo noisy; done`)
  await expect.poll(() => screen(page)).toContain('noisy')
  const session = await current(page)
  let noisyPid = ''
  await expect
    .poll(async () => {
      const text = await session.evaluate((s) =>
        s.runtime.filesystem.readText('/tmp/noisy.pid').catch(() => ''),
      )
      noisyPid = (text ?? '').trim()
      return /^\d+$/.test(noisyPid)
    })
    .toBe(true)
  await expect
    .poll(() =>
      session.evaluate(
        async (s, pid) => Boolean(await s.runtime.filesystem.lookup(`/proc/${pid}`)),
        noisyPid,
      ),
    )
    .toBe(true)
  await page.locator(`.wos-win[data-window-id="${noisyId}"] .wos-win-close`).click()
  await expect
    .poll(() => desktopApi.evaluate((d) => d.desktopSnapshot().windowIds))
    .toEqual(['terminal-2'])
  await expect
    .poll(
      () =>
        session.evaluate(
          async (s, pid) => Boolean(await s.runtime.filesystem.lookup(`/proc/${pid}`)),
          noisyPid,
        ),
      { timeout: 30_000 },
    )
    .toBe(false)
  await submit(page, 'echo AFTER_NOISY_CLOSE')
  await expect.poll(() => screen(page)).toMatch(/AFTER_NOISY_CLOSE\n~ \$$/)

  // Regression P1-2: launch wl-shm (no text-input) and verify typing + paste do NOT leak into
  // Terminal 2.
  const shmBytes = await buildWaylandShmGuestWasm()
  await installBinary(page, '/home/user/wl-shm', shmBytes)
  await submit(page, './wl-shm')
  await expect(page.locator('.wayland-window').first()).toBeVisible()
  await page.keyboard.type('zqzq')
  await page.evaluate(() => {
    const data = new DataTransfer()
    data.setData('text/plain', 'LEAK_PASTE_TEST')
    const ev = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(ev, 'clipboardData', { value: data })
    document.activeElement?.dispatchEvent(ev)
  })
  await page.locator('.wayland-window .wayland-close').click()
  await expect(page.locator('.wayland-window')).toHaveCount(0)
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
  const afterWlClose = await screen(page)
  expect(afterWlClose).not.toContain('zqzq')
  expect(afterWlClose).not.toContain('LEAK_PASTE_TEST')

  // Launch wl-shm + sibling terminal concurrently; explicit poweroff halts everything.
  await submit(page, './wl-shm')
  await expect(page.locator('.wayland-window').first()).toBeVisible()

  await desktopApi.evaluate((d) => d.openNewTerminal())
  await expect.poll(() => desktopApi.evaluate((d) => d.desktopSnapshot().windowIds.length)).toBe(3)
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/~ \$$/)

  await submit(page, 'poweroff')
  await expect(page.locator('.wayland-window')).toHaveCount(0)
  await halted(page)
})

function tagMobileSwitcherButtons(): void {
  const buttons = document.querySelectorAll<HTMLButtonElement>('.wos-mobile-switcher button')
  for (const btn of buttons) {
    btn.dataset.identityToken = btn.dataset.windowId ?? btn.dataset.action ?? 'unknown'
  }
}

test.describe('mobile multi-window switcher', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })

  test('shows one active window plus switcher bar while preserving background client and pinch-zoom immunity', async ({
    page,
  }) => {
    await openDesktop(page)
    const shmBytes = await buildWaylandShmGuestWasm()
    await installBinary(page, '/home/user/wl-shm', shmBytes)
    await submit(page, './wl-shm')

    const switcher = page.locator('.wos-mobile-switcher')
    const newTermBtn = switcher.locator('[data-action="new-terminal"]')
    await expect(switcher).toBeVisible()
    await expect(switcher.locator('.wos-switch-btn')).toHaveCount(2)
    await expect(newTermBtn).toBeVisible()
    await expect(page.locator('.wayland-window')).toBeVisible()

    // Tag switcher buttons to assert DOM element identity survives switching and new windows.
    await page.evaluate(tagMobileSwitcherButtons)

    // Switch to Terminal 1 via mobile switcher bar; Wayland client stays alive in background.
    await switcher.locator('.wos-switch-btn', { hasText: 'Terminal 1' }).tap()
    await expect(windowFrame(page, FIRST_TERMINAL)).toBeVisible()
    await expect(page.locator('.wayland-window')).toBeHidden()
    await expect(page.locator('#keys')).toBeVisible()

    // Switch back to Wayland window and confirm its pixels are still live.
    await switcher.locator('.wos-switch-btn', { hasText: 'waffle-wat-shm' }).tap()
    await expect(page.locator('.wayland-window')).toBeVisible()
    await expect
      .poll(() => sampleCanvasPixel(page, '.wayland-window .wayland-canvas', 32, 32))
      .toEqual([0xff, 0x20, 0x10, 0xff])

    // Tap + Term in the mobile switcher bar to open a second terminal window.
    const desktopApi = await loadDesktopModule(page)
    await newTermBtn.tap()
    await waitTerminalReady(page, desktopApi, 3)
    await expect(switcher.locator('.wos-switch-btn')).toHaveCount(3)
    await expect(switcher.locator('.wos-switch-btn', { hasText: 'Terminal 2' })).toHaveClass(
      /is-active/,
    )
    await command(page, 'echo MOBILE_NEW_TERM_OK', 'MOBILE_NEW_TERM_OK')

    // Assert original window buttons and + Term kept their exact DOM elements.
    const preservedTokens = await page.evaluate(() => ({
      first:
        document.querySelector<HTMLButtonElement>(
          '.wos-mobile-switcher .wos-switch-btn[data-window-id="terminal-1"]',
        )?.dataset.identityToken ?? null,
      newTerm:
        document.querySelector<HTMLButtonElement>(
          '.wos-mobile-switcher [data-action="new-terminal"]',
        )?.dataset.identityToken ?? null,
    }))
    expect(preservedTokens).toEqual({
      first: 'terminal-1',
      newTerm: 'new-terminal',
    })

    // Exit Terminal 2 and switch back to the Wayland window.
    await submit(page, 'exit')
    await expect(switcher.locator('.wos-switch-btn')).toHaveCount(2)
    await switcher.locator('.wos-switch-btn', { hasText: 'waffle-wat-shm' }).tap()
    await expect(page.locator('.wayland-window')).toBeVisible()

    // Assert pinch-zoom immunity: visualViewport scale > 1.01 leaves <main> bounds unchanged.
    const beforeZoom = await page.locator('main').boundingBox()
    await page.evaluate(() => {
      const vp = window.visualViewport
      if (!vp) return
      Object.defineProperties(vp, {
        height: { value: 320, configurable: true },
        offsetTop: { value: 90, configurable: true },
        scale: { value: 2, configurable: true },
      })
      vp.dispatchEvent(new Event('resize'))
    })
    expect(await page.locator('main').boundingBox()).toEqual(beforeZoom)

    // Close Wayland window -> switcher hides and Terminal 1 fills the stage again.
    await page.locator('.wayland-window .wayland-close').click()
    await expect(page.locator('.wayland-window')).toHaveCount(0)
    await expect(switcher).toBeHidden()
    await expect(windowFrame(page, FIRST_TERMINAL)).toBeVisible()
  })
})
