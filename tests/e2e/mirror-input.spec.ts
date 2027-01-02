import { expect, type CDPSession, type Page } from '@playwright/test'
import { Phase } from '../../src/session/state'
import { ShellMode } from '../../src/shell-mode'
import { command, paste, promptRows, rendered, shellPid, submit } from './console'
import { FIRST_TERMINAL, openDesktop, windowFrame } from './desktop'
import {
  closeButton,
  desktopNotice,
  openSystemMenu,
  systemButton,
  systemItem,
  task,
} from './desktop-controls'
import { softType } from './early'
import { rejoinMirror } from './mirror-gate'
import { raw } from './raw'
import {
  BOOT_TIMEOUT_MS,
  current,
  follower,
  mirrorReady,
  open,
  screen,
  shellUrl,
  test,
} from './workspace'

test.describe.configure({ timeout: 120_000 })

const Output = { Main: 'Main', Popup: 'Desktop 2' } as const
const Panel = { System: 'system menu', Commands: 'Command bar' } as const
const Composition = { Commit: 'commit', Cancel: 'cancel' } as const

function compose(cdp: CDPSession, text: string) {
  return cdp.send('Input.imeSetComposition', {
    text,
    selectionStart: text.length,
    selectionEnd: text.length,
  })
}

/** The last edit of the old composition can arrive after the browser has moved focus.
 * Let Chromium do the edit and report it as a final IME input, without a second start. */
async function lateCommit(page: Page) {
  await page.evaluate(() => {
    const field = document.activeElement!
    document.addEventListener(
      'input',
      (event) => {
        event.stopImmediatePropagation()
        const options = {
          bubbles: true,
          data: '旧',
          inputType: 'insertCompositionText',
          isComposing: true,
        }
        field.dispatchEvent(new InputEvent('input', options))
        field.dispatchEvent(new CompositionEvent('compositionend', options))
      },
      { once: true, capture: true },
    )
    if (!document.execCommand('insertText', false, '旧')) throw new Error('Missing text input')
  })
}

/** Native IME can miss an inert target. Deliver a late edit to the actual replacement too. */
function unadmittedEdit(node: Element, before: Element) {
  if (!(node instanceof HTMLTextAreaElement) || node === before)
    throw new Error('Missing replacement input')
  const inert = Boolean(node.closest('[inert]'))
  const edit = { bubbles: true, cancelable: true, data: '遅' }
  const started = node.dispatchEvent(new CompositionEvent('compositionstart', edit))
  node.value = edit.data
  const accepted = node.dispatchEvent(
    new InputEvent('input', {
      ...edit,
      inputType: 'insertCompositionText',
      isComposing: true,
    }),
  )
  const remaining = node.value
  const ended = node.dispatchEvent(new CompositionEvent('compositionend', edit))
  return { inert, started, accepted, remaining, ended }
}

for (const mode of [ShellMode.Console, ShellMode.Desktop]) {
  test(`a ${mode} mirror discards unadmitted IME edits before the next soft key`, async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'Driving a native input method requires Chromium.')
    await open(page, '/', mode)
    await command(page, 'echo selected', 'selected')
    const other = await follower(page, shellUrl('/', mode))
    await mirrorReady(other)
    const cdp = await other.context().newCDPSession(other)
    const mount = other.locator(mode === ShellMode.Console ? '#terminal' : '.wos-terminal-window')
    const field = mount.locator('textarea.ghostty-webgpu-input')
    await using original = await field.elementHandle()
    const extra = mode === ShellMode.Desktop
    await rejoinMirror(other, {
      extra,
      blocked: async () => {
        await compose(cdp, '未')
        await cdp.send('Input.insertText', { text: '未' })
        const rejected = await field.evaluate(unadmittedEdit, original)
        expect(rejected).toEqual({
          inert: true,
          started: false,
          accepted: false,
          remaining: '',
          ended: false,
        })
        await expect(field).toHaveValue('')
      },
    })
    await rendered(other)
    await expect(field).toBeFocused()
    await softType(other, 'x')
    await expect.poll(() => screen(page)).toMatch(/x$/)
    expect(await promptRows(page)).toEqual(['~', '❯ x'])
    await compose(cdp, '中')
    await compose(cdp, '')
    await softType(other, 'y')
    await expect.poll(() => screen(page)).toMatch(/~\n❯ xy$/)
    await using previous = await field.elementHandle()
    await compose(cdp, '旧')
    await expect(field).toHaveValue(/旧$/)
    await rejoinMirror(other, { extra })
    await expect(field).toBeFocused()
    expect(await field.evaluate((node, old) => node !== old, previous)).toBe(true)
    await lateCommit(other)
    await softType(other, 'z')
    await expect.poll(() => screen(page)).toMatch(/z$/)
    expect(await promptRows(page)).toEqual(['~', '❯ xyz'])
    await compose(cdp, '新')
    await cdp.send('Input.insertText', { text: '新' })
    await expect.poll(() => screen(page)).toMatch(/~\n❯ xyz新$/)
  })
}

test('closing the follower system menu returns the keyboard to the selected terminal', async ({
  page,
}) => {
  await openDesktop(page)
  const other = await follower(page, shellUrl('/', ShellMode.Desktop))
  await mirrorReady(other)
  const menu = await openSystemMenu(other)
  await other.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  await mirrorReady(other)
  expect(await other.evaluate(() => document.activeElement?.tagName)).toBe('TEXTAREA')
  await command(other, 'echo returned', 'returned')
})

async function moveMirror(main: Page) {
  await openSystemMenu(main)
  const [popup] = await Promise.all([
    main.waitForEvent('popup'),
    systemItem(main, 'Open desktop').click(),
  ])
  await expect(systemButton(popup)).toBeVisible()
  await main.bringToFront()
  await openSystemMenu(main)
  await systemItem(main, 'Move terminal to ' + Output.Popup).click()
  await expect(windowFrame(main, FIRST_TERMINAL)).toHaveCount(0)
  await popup.bringToFront()
  return popup
}

async function openPanel(owner: Page, panel: (typeof Panel)[keyof typeof Panel]) {
  if (panel === Panel.System) {
    const menu = await openSystemMenu(owner)
    await expect(systemItem(owner, Panel.Commands)).toBeFocused()
    return menu
  }
  await task(owner, Panel.Commands).click()
  const search = owner.getByRole('combobox', { name: 'Search commands' })
  await expect(search).toBeFocused()
  return search
}

/** Read the guest's decimal bytes, ignoring only size reports from switching writers. */
async function received(leader: Page) {
  const output = (await screen(leader)).split('RAW\n').at(-1)!
  return output
    .replaceAll(/size \d+x\d+/g, '')
    .trim()
    .split(/\s+/)
}

for (const output of Object.values(Output)) {
  for (const panel of Object.values(Panel)) {
    test(`Escape returns input from the ${panel} to the mirror on ${output}`, async ({ page }) => {
      // Desktop presents a Console leader's writable grant in a real terminal window.
      await open(page)
      const pid = await shellPid(page)
      await raw(page)
      const main = await follower(page, shellUrl('/', ShellMode.Desktop))
      await mirrorReady(main)
      await expect(systemButton(main)).toBeVisible()
      const owner = output === Output.Main ? main : await moveMirror(main)
      const field = windowFrame(owner, FIRST_TERMINAL).locator('.ghostty-webgpu-input')
      await expect(field).toBeFocused()
      await owner.keyboard.press('a')
      await expect.poll(() => received(page)).toEqual(['097'])
      const active = await openPanel(owner, panel)
      await owner.keyboard.press('Escape')
      await expect(active).toBeHidden()
      await owner.keyboard.press('b')
      await expect(field).toBeFocused()
      await expect.poll(() => received(page)).toEqual(['097', '098'])
      await owner.keyboard.press('q')
      await expect.poll(() => screen(page)).toMatch(/~\n❯$/)
      const marker = 'back-' + crypto.randomUUID().slice(0, 8)
      await owner.keyboard.type(`echo ${marker}-$$`)
      await owner.keyboard.press('Enter')
      await expect.poll(() => screen(page)).toContain(`\n${marker}-${pid}\n~\n❯`)
    })
  }
}

/** WebKit can skip native buttons with either Tab or Option+Tab, depending on preferences. */
async function reverseTabForButtons(page: Page, browserName: string) {
  const plain = 'Shift+Tab'
  if (browserName !== 'webkit') return plain
  expect(page.url()).toBe('about:blank')
  await page.setContent('<input><button>Probe</button><div id="start" tabindex="-1">Start</div>')
  const start = page.locator('#start')
  await start.focus()
  await expect(start).toBeFocused()
  await page.keyboard.press(plain)
  const target = await page.evaluate(() => document.activeElement?.tagName)
  if (target === 'BUTTON') return plain
  expect(target).toBe('INPUT')
  return 'Alt+Shift+Tab'
}

test('Settings keeps the mirror ready and returns typing to the same Bash on Main', async ({
  page,
  browserName,
}) => {
  const reverseTab = await reverseTabForButtons(page, browserName)
  await open(page)
  const pid = await shellPid(page)
  const main = await follower(page, shellUrl('/', ShellMode.Desktop))
  await mirrorReady(main)
  const terminal = windowFrame(main, FIRST_TERMINAL)
  const field = terminal.locator('.ghostty-webgpu-input')
  await expect(field).toBeFocused()
  await expect.poll(() => screen(main)).toContain(`\nshell=${pid}\n~\n❯`)
  const status = main.locator('#boot-progress').and(main.getByRole('status'))
  const ready = await status.innerText()
  await using session = await current(main)
  await using grant = await session.evaluateHandle((s) => s.mirrors!.extras[0]!)
  const sameGrant = () => session.evaluate((s, offer) => s.mirrors?.extras.includes(offer), grant)

  const settings = main.locator('.wos-app-window[data-app-id="Settings"]')
  const close = closeButton(settings)
  async function openSettings() {
    await task(main, 'Settings').click()
    await expect(settings).toHaveClass(/is-focused/)
    await expect.poll(() => settings.evaluate((el) => el.getAnimations().length)).toBe(0)
    expect.soft(await status.innerText()).toBe(ready)
    expect.soft(await desktopNotice(main).isVisible()).toBe(false)
    expect.soft(await sameGrant()).toBe(true)
    await expect.soft(settings.locator('.desktop-client')).toBeFocused()
  }

  async function checkBash() {
    await expect(settings).toHaveCount(0)
    await expect(terminal).toHaveClass(/is-focused/)
    await expect.soft(field).toBeFocused()
    const marker = 'settings-' + crypto.randomUUID().slice(0, 8)
    await submit(main, `echo ${marker}-$$`)
    for (const side of [page, main]) {
      await expect.poll(() => screen(side)).toContain(`\n${marker}-${pid}\n~\n❯`)
    }
    expect(await sameGrant()).toBe(true)
  }

  // Close directly from the title bar. Clicking inside Settings could repair stale taskbar focus.
  await openSettings()
  await close.click()
  await checkBash()

  await task(main, 'Settings').click()
  await settings.getByRole('button', { name: 'Shortcuts', exact: true }).click()
  await expect(settings.getByRole('region', { name: 'Shortcuts' })).toBeVisible()
  await expect(status).toHaveText(ready)
  await expect(desktopNotice(main)).toBeHidden()
  await close.click()
  await expect(settings).toHaveCount(0)
  await expect(field).toBeFocused()

  await main.emulateMedia({ reducedMotion: 'no-preference' })
  await expect(main.locator('.waffle-desktop')).toHaveAttribute('data-motion', 'true')
  const workspace = main.getByRole('button', { name: 'Desktop 1', exact: true })
  await expect(workspace).toHaveAttribute('aria-current', 'true')
  await workspace.click()
  await openSettings()
  await close.click()
  await checkBash()

  await openSettings()
  const maximize = settings.getByRole('button', { name: 'Maximize', exact: true })
  const minimize = settings.getByRole('button', { name: 'Minimize', exact: true })
  for (const control of [maximize, minimize, close]) {
    await main.keyboard.press(reverseTab)
    await expect(control).toBeFocused()
  }
  await main.keyboard.press('Enter')
  await checkBash()
  // The retiring frame loses its app-window class before the exit animation ends.
  await expect(main.locator('.wos-win[data-app-id="Settings"]')).toHaveCount(0)
  await expect(field).toBeFocused()
})

test('a follower waiting notice leaves an outside field focused on reattachment', async ({
  page,
}) => {
  await open(page)
  const other = await follower(page, shellUrl('/', ShellMode.Console))
  await mirrorReady(other)
  await using outside = await other.evaluateHandle(() => {
    const field = document.createElement('input')
    field.style.cssText = 'position: fixed; top: 50%; left: 50%; z-index: 1'
    document.body.append(field)
    return field
  })
  const focused = () => outside.evaluate((field) => document.activeElement === field)
  await rejoinMirror(other, {
    waiting: async () => {
      await outside.click()
      expect(await focused()).toBe(true)
    },
    blocked: async () => {
      expect(await focused()).toBe(true)
    },
  })
  await rendered(other)
  expect(await focused()).toBe(true)
  await other.keyboard.type('outside')
  expect(await outside.evaluate((field) => field.value)).toBe('outside')
})

async function holdPromotion(other: Page, endAtPromotion = false) {
  const owner = await current(other)
  // Keep the local parser reset pending while the page already accepts typing.
  return owner.evaluateHandle(
    (s, endAt) => {
      const changed = s.onChange!
      const field = document.activeElement!
      // End before final input, in the same task as the handoff. Ghostty
      // can still have a deferred commit even with an empty DOM field.
      s.onChange = (state) => {
        if (state.phase !== endAt) return changed(state)
        s.onChange = changed
        field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '旧' }))
        changed(state)
      }
      const probe = s.platform.probeRuntimeSupport
      const release = Promise.withResolvers<void>()
      let entered = false
      s.platform.probeRuntimeSupport = async () => {
        entered = true
        await release.promise
        return probe.call(s.platform)
      }
      return {
        entered: () => entered,
        resume() {
          s.onChange = changed
          s.platform.probeRuntimeSupport = probe
          release.resolve()
        },
      }
    },
    endAtPromotion ? Phase.Booting : undefined,
  )
}

async function cancelDuringPromotion(page: Page, cancel: (other: Page) => Promise<void>) {
  await open(page)
  const other = await follower(page, shellUrl('/', ShellMode.Console))
  await mirrorReady(other)
  await command(other, "printf '\\033[>31u\\033[?1hkitty\\n'", 'kitty')
  const gate = await holdPromotion(other)
  try {
    await page.close()
    await expect.poll(() => gate.evaluate((g) => g.entered())).toBe(true)
    await expect(other.locator('#console textarea')).toBeFocused()
    await other.keyboard.type('echo stale')
    await other.keyboard.press('Enter')
    await cancel(other)
    await other.keyboard.type('echo ')
    await paste(other, 'fresh')
    await other.keyboard.press('Enter')
  } finally {
    await gate.evaluate((g) => g.resume())
  }
  await expect.poll(() => screen(other)).toContain('~\n❯ echo fresh\nfresh\n~\n❯')
  expect(await screen(other)).not.toContain('stale')
  await command(other, 'echo continued', 'continued')
}

test('promotion cancels a command typed under the previous shell’s Kitty keyboard mode', async ({
  page,
}) => {
  await cancelDuringPromotion(page, (other) => other.keyboard.press('Control+c'))
})

test.describe('touch Ctrl during promotion', () => {
  test.use({ hasTouch: true })

  test('the latch cancels queued typing with a soft c and releases before fresh input', async ({
    page,
  }) => {
    await cancelDuringPromotion(page, async (other) => {
      const ctrl = other.getByRole('button', { name: 'Ctrl', exact: true })
      await ctrl.tap()
      await expect(ctrl).toHaveAttribute('aria-pressed', 'true')
      await softType(other, 'c')
      await expect(ctrl).toHaveAttribute('aria-pressed', 'false')
    })
  })
})

test('promotion ends a live composition before admitting early console typing', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Driving a native input method requires Chromium.')
  await open(page)
  const other = await follower(page, shellUrl('/', ShellMode.Console))
  await mirrorReady(other)
  const gate = await holdPromotion(other)
  const field = other.locator('#console textarea')
  const cdp = await other.context().newCDPSession(other)
  try {
    await expect(field).toBeFocused()
    await cdp.send('Input.imeSetComposition', { text: '日', selectionStart: 1, selectionEnd: 1 })
    await expect(field).toHaveValue('日')
    await field.dispatchEvent('keydown', { key: 'Backspace', code: 'Backspace', isComposing: true })
    await page.close()
    await expect.poll(() => gate.evaluate((g) => g.entered())).toBe(true)
    await expect(field).toBeFocused()
    await field.dispatchEvent('keyup', { key: 'Backspace', code: 'Backspace' })
    await other.keyboard.type('echo earlyx')
    await other.keyboard.press('Backspace')
    await other.keyboard.press('Enter')
  } finally {
    await gate.evaluate((g) => g.resume())
    await cdp.detach()
  }
  await expect.poll(() => screen(other)).toContain('~\n❯ echo early\nearly\n~\n❯')
  expect(await screen(other)).not.toContain('日')
})

async function composeDuringPromotion(leader: Page, other: Page, cdp: CDPSession) {
  const gate = await holdPromotion(other)
  const field = other.locator('#console .ghostty-webgpu-input')
  await using original = await field.elementHandle()
  try {
    await leader.close()
    await expect.poll(() => gate.evaluate((g) => g.entered())).toBe(true)
    await expect(field).toBeFocused()
    await other.keyboard.type('echo ')
    await compose(cdp, 'ni')
    await expect(field).toHaveValue('ni')
  } finally {
    await gate.evaluate((g) => g.resume())
  }
  // The prefix reaching the local Bash proves the parser reset and handoff both ran.
  await expect.poll(() => screen(other), { timeout: BOOT_TIMEOUT_MS }).toContain('~\n❯ echo')
  expect(await field.evaluate((node, before) => node === before, original)).toBe(true)
  await expect(field).toBeFocused()
}

for (const edit of Object.values(Composition)) {
  test(`${edit} a composition started during Console promotion`, async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Driving a native input method requires Chromium.')
    await open(page)
    const other = await follower(page, shellUrl('/', ShellMode.Console))
    await mirrorReady(other)
    const cdp = await other.context().newCDPSession(other)
    try {
      await composeDuringPromotion(page, other, cdp)
      if (edit === Composition.Commit) await cdp.send('Input.insertText', { text: '你' })
      else await compose(cdp, '')
      await other.keyboard.type('x')
      await other.keyboard.press('Enter')
    } finally {
      await cdp.detach()
    }
    const expected = edit === Composition.Commit ? '你x' : 'x'
    await expect.poll(() => screen(other)).toMatch(/x\n~\n❯$/)
    expect(await screen(other)).toContain(`~\n❯ echo ${expected}\n${expected}\n~\n❯`)
  })
}

async function typeOldWord(page: Page) {
  const field = page.locator('#console textarea')
  const key = { key: 'Unidentified', code: '' }
  await field.dispatchEvent('keydown', key)
  await softType(page, 'old')
  await field.dispatchEvent('keyup', key)
}

for (const edit of ['pending composition', 'soft keyboard text']) {
  test(`promotion discards ${edit} before the first new command`, async ({ page }) => {
    await open(page)
    const other = await follower(page, shellUrl('/', ShellMode.Console))
    await mirrorReady(other)
    const field = other.locator('#console textarea')
    await expect(field).toBeFocused()
    const pending = edit === 'pending composition'
    const gate = await holdPromotion(other, pending)
    try {
      if (pending) await field.dispatchEvent('compositionstart', { bubbles: true })
      else await typeOldWord(other)
      await expect(field).toHaveValue(pending ? '' : 'old')
      await page.close()
      await expect.poll(() => gate.evaluate((g) => g.entered())).toBe(true)
      await expect(field).toBeFocused()
      await expect(field).toHaveValue('')
      await other.keyboard.type('echo first')
      await other.keyboard.press('Enter')
    } finally {
      await gate.evaluate((g) => g.resume())
    }
    await expect.poll(() => screen(other)).toContain('~\n❯ echo first\nfirst\n~\n❯')
  })
}
