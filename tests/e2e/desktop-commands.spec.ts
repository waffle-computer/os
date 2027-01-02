import { expect, type Locator, type Page } from '@playwright/test'
import type { Listing, Result } from '../../src/commands/contract'
import { LayoutMode } from '../../src/wm'
import { runShellCapture, screen, submit } from './console'
import { FIRST_TERMINAL, openDesktop, rectOf, windowFrame } from './desktop'
import { chooseLayout, closeButton, openSystemMenu, systemItem, task } from './desktop-controls'
import { holdAsset, waitForAsset } from './held-asset'
import { current, test } from './workspace'

test.use({ viewport: { width: 1360, height: 900 } })
test.describe.configure({ timeout: 180_000 })

test.beforeEach(async ({ page }) => {
  await openDesktop(page)
  await expect(task(page, 'Files')).toBeVisible()
})

const filesWindow = (page: Page) => page.locator('.wos-app-window[data-app-id="Files"]')
const nordWallpaper = '**/nord-1-rooftop-view*.webp'

async function json(page: Page, line: string, code = 0) {
  const output = await runShellCapture(page, line)
  expect(output).toMatchObject({ code, stderr: '' })
  const result = JSON.parse(output.stdout) as Result
  if (code === 0) expect(result.ok).toBe(true)
  else expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/\S/) })
  return result
}

async function list(page: Page): Promise<Listing> {
  const listing = await json(page, 'waffle list --json')
  if (!listing.ok || !listing.windows || !listing.apps || !listing.desktops || !listing.outputs)
    throw new Error('Incomplete desktop listing: ' + JSON.stringify(listing))
  const { windows, apps, desktops, outputs } = listing
  return { windows, apps, desktops, outputs }
}

/** The WM reports rectangles in output coordinates, below the top bar. */
async function drawn(page: Page, frame: Locator) {
  const id = await frame.getAttribute('data-window-id')
  const box = await rectOf(page, id!)
  const output = await page.locator('.wos-wm').boundingBox()
  return { ...box, x: box.x - output!.x, y: box.y - output!.y }
}

async function returnToShell(page: Page) {
  await task(page, 'Terminal').click()
  await expect(windowFrame(page, FIRST_TERMINAL)).toHaveClass(/is-focused/)
  await expect.poll(() => screen(page)).toMatch(/~\n❯$/)
}

test('Bash reports the rectangles on screen and cannot focus a replacement by a retired ID', async ({
  page,
}) => {
  const opened = await json(page, 'open -a Files --json && waffle window focus Terminal >/dev/null')
  const files = filesWindow(page)
  const shell = windowFrame(page, FIRST_TERMINAL)
  await expect(files).toBeVisible()
  await expect(shell).toHaveClass(/is-focused/)
  const { windows, outputs, desktops, apps } = await list(page)
  expect(apps).toEqual(expect.arrayContaining(['Files', 'Settings', 'Terminal']))
  const file = windows.find((win) => win.app === 'Files')!
  const terminal = windows.find((win) => win.focused)!
  expect(file.id).toMatch(/^w\d+$/)
  expect(opened).toMatchObject({ target: file.id })
  expect(terminal.title).toBe('Terminal 1')
  expect(outputs).toContainEqual({ id: terminal.output, layout: LayoutMode.Floating })
  expect(desktops).toContainEqual({ id: terminal.desktop, output: terminal.output, active: true })
  const placed = await json(page, 'waffle window place Files left-half --json')
  const moved = await json(page, 'waffle window place right-half --json')
  const left = await drawn(page, files)
  const right = await drawn(page, shell)
  expect(left.x + left.width).toBe(right.x)
  expect(right.width).toBe(left.width)
  expect(placed).toMatchObject({ target: file.id, changed: true, before: file.rect, after: left })
  expect(moved).toMatchObject({
    target: terminal.id,
    changed: true,
    before: terminal.rect,
    after: right,
  })
  expect(await json(page, 'waffle window place right-half --json')).toMatchObject({
    changed: false,
    before: right,
    after: right,
  })

  const focus = 'waffle window focus ' + file.id
  await submit(page, focus)
  await expect(files).toHaveClass(/is-focused/)
  await task(page, 'Files').click()
  await expect(files).toHaveAttribute('hidden', '')
  await expect(shell).toHaveClass(/is-focused/)
  await expect.poll(() => screen(page)).toMatch(/~\n❯$/)
  expect(await json(page, 'waffle window place Files left-half --json', 1)).toMatchObject({
    error: expect.stringContaining(focus),
  })
  await submit(page, focus)
  await expect(files).toHaveClass(/is-focused/)
  await closeButton(files).click()
  await expect(files).toHaveCount(0)
  await task(page, 'Files').click()
  await expect(files).toHaveClass(/is-focused/)
  await returnToShell(page)
  await json(page, focus + ' --json', 1)
  await expect(shell).toHaveClass(/is-focused/)
  expect((await list(page)).windows.map((win) => win.id)).not.toContain(file.id)
})

test('plain and JSON listings follow a layout chosen in the command bar', async ({ page }) => {
  const initial = await list(page)
  const id = initial.windows.find((win) => win.focused)!.output
  expect(initial.outputs).toEqual([{ id, layout: LayoutMode.Floating }])
  await chooseLayout(page, LayoutMode.Tiling)
  expect((await list(page)).outputs).toEqual([{ id, layout: LayoutMode.Tiling }])
  const plain = await runShellCapture(page, 'waffle list')
  expect(plain).toMatchObject({ code: 0, stderr: '' })
  expect(plain.stdout).toContain(`Outputs: ${id} (tiling)`)
})

test('a detached shell places its own terminal while another terminal has focus', async ({
  page,
}) => {
  const [first] = (await list(page)).windows
  // Bash leads the process group so Python can call setsid before replacing itself with sh.
  const detached = `bash -c 'python3 -c "$1"; exit $?' _ 'import os; os.setsid(); os.execv("/bin/sh", ["sh", "-c", "waffle window place right-half --json"])'`
  const result = await json(page, 'open -n -a Terminal >/dev/null && ' + detached)
  await expect(windowFrame(page, 'terminal-2')).toHaveClass(/is-focused/)
  const after = await drawn(page, windowFrame(page, FIRST_TERMINAL))
  expect(result).toMatchObject({ target: first!.id, changed: true, after })
  const { windows } = await list(page)
  expect(windows).toHaveLength(2)
  const ambiguous = await json(page, 'waffle window focus Terminal --json', 1)
  if (ambiguous.ok) throw new Error('Expected both matching terminals')
  for (const win of windows) {
    expect(ambiguous.error).toContain(win.id)
    expect(ambiguous.error).toContain(win.title)
    expect(ambiguous.error).toContain(win.desktop)
  }
})

test('open and xdg-open use the quoted working directory and keep paths under Home', async ({
  page,
}) => {
  const files = filesWindow(page)
  const note = 'Friday notes.txt'
  await submit(
    page,
    `mkdir "Field work" && (cd "Field work" && printf %s "Bring tea" > "${note}" && xdg-open "./${note}")`,
  )
  await expect(files).toHaveClass(/is-focused/)
  const preview = files.locator('.wf-preview pre')
  await expect(preview).toHaveText('Bring tea')
  await returnToShell(page)
  await submit(page, '(cd "Field work" && open .)')
  await expect(files).toHaveClass(/is-focused/)
  await expect(preview).toBeHidden()
  await expect(files.getByRole('button', { name: note, exact: true })).toBeVisible()
  await returnToShell(page)
  const outside = await runShellCapture(page, 'open ../..')
  expect(outside).toMatchObject({ code: 1, stdout: '', stderr: expect.stringMatching(/Home/) })
  await json(page, 'waffle window place --json', 2)
  await submit(page, 'waffle open -a Settings')
  await expect(page.locator('.wos-app-window[data-app-id="Settings"]')).toHaveClass(/is-focused/)
})

test('Stop cancels a pending theme, blocks further commands and leaves Bash running', async ({
  page,
}) => {
  const desktop = page.locator('main.waffle-desktop')
  await expect(desktop).toHaveAttribute('data-theme', 'tokyo-night')
  const wall = await holdAsset(page, nordWallpaper)
  const resume = page.getByRole('button', { name: 'Resume', exact: true })
  try {
    await submit(page, 'waffle theme nord; echo stopped=$?')
    await waitForAsset(page, wall)
    await expect(page.getByText(/Terminal 1 · .*theme/i)).toBeVisible()
    await page.getByRole('button', { name: 'Stop', exact: true }).click()
    await expect(resume).toBeVisible()
  } finally {
    wall.release()
  }
  await expect.poll(() => screen(page)).toMatch(/\nstopped=1\n~\n❯$/)
  const body = windowFrame(page, FIRST_TERMINAL).locator('.wos-win-body')
  await body.click()
  await json(page, 'waffle theme everforest --json', 1)
  await expect(desktop).toHaveAttribute('data-theme', 'tokyo-night')
  expect(await runShellCapture(page, 'status')).toMatchObject({
    code: 0,
    stdout: expect.stringContaining('/home/user on OPFS'),
  })
  await task(page, 'Settings').click()
  await page.getByRole('button', { name: 'Everforest', exact: true }).click()
  await expect(desktop).toHaveAttribute('data-theme', 'everforest')
  await returnToShell(page)
  await resume.click()
  await body.click()
  expect(await json(page, 'waffle theme nord --json')).toMatchObject({
    changed: true,
    before: 'everforest',
    after: 'nord',
  })
  await expect(desktop).toHaveAttribute('data-theme', 'nord')
  expect(await json(page, 'waffle set theme nord --json')).toMatchObject({ changed: false })
})

test('locking blocks the pending command and the next command in the same script', async ({
  page,
}) => {
  const desktop = page.locator('main.waffle-desktop')
  await expect(desktop).toHaveAttribute('data-theme', 'tokyo-night')
  const owner = await current(page)
  const wall = await holdAsset(page, nordWallpaper)
  const locked = page.getByRole('dialog', { name: 'Locked' })
  try {
    await submit(
      page,
      'waffle theme nord; first=$?; waffle theme everforest; echo "$first $?" >/tmp/locked',
    )
    await waitForAsset(page, wall)
    await openSystemMenu(page)
    await systemItem(page, 'Lock screen').click()
    await expect(locked).toBeVisible()
  } finally {
    wall.release()
  }
  await expect
    .poll(() =>
      owner.evaluate((s) => s.runtime.filesystem.readText('/tmp/locked').catch(() => undefined)),
    )
    .toBe('1 1\n')
  await locked.locator('.lock-clock').click()
  await locked.getByRole('button', { name: 'Unlock' }).click()
  await expect(locked).toBeHidden()
  await expect(desktop).toHaveAttribute('data-theme', 'tokyo-night')
})

test('a deleted working directory permits status but cannot default open to Home', async ({
  page,
}) => {
  const deleted = 'dir=/tmp/removed-$$; mkdir "$dir" && cd "$dir" && rmdir "$dir"'
  const result = await runShellCapture(page, '(' + deleted + ' && status && open . --json)')
  expect(result.code).toBe(1)
  expect(result.stderr).toBe('')
  expect(result.stdout).toContain('/home/user on OPFS')
  expect(JSON.parse(result.stdout.trimEnd().split('\n').at(-1)!)).toEqual({
    ok: false,
    error: 'Working directory unavailable. Change to a directory in Home and retry.',
  })
  await expect(filesWindow(page)).toHaveCount(0)
})
