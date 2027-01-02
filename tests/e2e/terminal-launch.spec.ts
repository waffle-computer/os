import { expect, type Page } from '@playwright/test'
import { command, shellPid, submit } from './console'
import { FIRST_TERMINAL, openDesktop, windowFrame } from './desktop'
import { task } from './desktop-controls'
import { queueTerminals } from './early'
import { shellOptions } from './shell-options'
import { current, screen, test, WorkspaceProfile } from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })
test.describe.configure({ timeout: 180_000 })

// Use the real menu and a stock interactive program. The alternate presenter
// maps the two fixed Codex commands to a live shell and a failing program.
async function setup(page: Page, startup?: string) {
  await shellOptions(
    page,
    '',
    (presentation) => `{ presentation: {
    ...${presentation},
    mount(ctx) {
      return ${presentation}.mount({
        ...ctx,
        newTerminal(output, launch) {
          if (launch?.command === '/usr/bin/codex && exit')
            return ctx.newTerminal(output, { ...launch, command: '/bin/bash --norc -i && exit' })
          if (launch?.command === '/usr/bin/codex resume --last && exit')
            return ctx.newTerminal(output, { ...launch, command: "/bin/sh -c 'echo launch-failed >&2; exit 1' && exit" })
          return ctx.newTerminal(output, launch)
        },
      })
    }
  } }`,
  )
  const desktop = await openDesktop(page)
  const owner = await current(page)
  await owner.evaluate(async (s, script) => {
    if (script) await s.runtime.filesystem.writeFile('/home/user/.bashrc', script)
    Object.assign(s, { hasProgram: (path: string) => path === '/usr/bin/codex' })
  }, startup)
  return { desktop, owner }
}

async function launch(page: Page) {
  await task(page, 'Command bar').click()
  const input = page.getByRole('combobox', { name: 'Search commands' })
  await input.fill('codex')
  const item = page.getByRole('option', { name: 'Codex', exact: true })
  await expect(item).toHaveAttribute('aria-selected', 'true')
  await input.press('Enter')
}

test('a new terminal runs its program before early typing and exits back to the first shell', async ({
  page,
}) => {
  const { desktop } = await setup(page)
  const original = await shellPid(page)
  const requests = await queueTerminals(page)
  await launch(page)
  await page.keyboard.type('echo started:$0:$$')
  await page.keyboard.press('Enter')
  await requests.open(0)
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/\nstarted:\/bin\/bash:\d+\n/)
  const shown = await screen(page)
  expect(shown.match(/\nstarted:\/bin\/bash:/g)).toHaveLength(1)
  expect(shown).not.toContain('started:/bin/bash:' + original + '\n')
  await submit(page, 'exit')
  await expect
    .poll(() => desktop.evaluate((d) => d.desktopSnapshot()))
    .toMatchObject({
      windowIds: [FIRST_TERMINAL],
      focusedId: FIRST_TERMINAL,
    })
  await expect(windowFrame(page, FIRST_TERMINAL)).toHaveClass(/is-focused/)
  expect(await shellPid(page)).toBe(original)
})

test('a failed launch keeps the error and a usable Bash prompt', async ({ page }) => {
  await setup(page)
  await task(page, 'Command bar').click()
  await page.getByRole('option', { name: 'Codex · Resume last session', exact: true }).click()
  await expect.poll(() => screen(page), { timeout: 60_000 }).toContain('\nlaunch-failed\n')
  await submit(page, 'echo usable')
  await expect.poll(() => screen(page)).toContain('\nusable\n')
})

test('Ctrl+C takes back a launch while the terminal is opening', async ({ page }) => {
  await setup(page)
  const requests = await queueTerminals(page)
  await launch(page)
  await page.keyboard.press('Control+c')
  await requests.open(0)
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/~\n❯$/)
  await command(page, 'echo cancelled', 'cancelled')
  expect(await screen(page)).not.toContain('/bin/bash --norc -i && exit')
})

test('a silent startup file still gets the launch line and keyboard at the input deadline', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'TerminalIo has the same deadline in every engine.')
  const { owner } = await setup(
    page,
    'read -rs first\necho "$first" > /tmp/first\nread -rs next\necho "$next" > /tmp/next\n',
  )
  await launch(page)
  const read = (path: string) =>
    owner.evaluate((s, file) => s.runtime.filesystem.readText(file).catch(() => ''), path)
  await expect
    .poll(() => read('/tmp/first'), { timeout: 90_000 })
    .toBe('/bin/bash --norc -i && exit\n')
  await submit(page, 'later')
  await expect.poll(() => read('/tmp/next')).toBe('later\n')
})
