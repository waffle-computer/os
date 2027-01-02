import { expect, type Page } from '@playwright/test'
import { RELEASE_BASE } from '../../scripts/release-pin'
import { DEFAULT_TERMCAP } from '../../src/session/etc'
import { ShellMode } from '../../src/shell-mode'
import { windowFrame } from './desktop'
import { command, runShellCapture, screen, submit } from './console'
import {
  confirmBar,
  current,
  type Fixture,
  open,
  ready,
  sessionState,
  test,
  waitForReboot,
} from './workspace'

const UPGRADE_TIMEOUT_MS = 120_000

// Read names only. The installer can unlink the journal between stat and readlink.
async function hasJournal({ runtime }: Fixture) {
  const root = await runtime.filesystem.root('/.waffle')
  const decoder = new TextDecoder()
  try {
    for await (const entries of root.readdir('.')) {
      if (entries.some((entry) => decoder.decode(entry.name) === 'pending')) return true
    }
    return false
  } finally {
    await root.close()
  }
}

// Programs become available before the installer finishes retiring the previous image.
async function expectSettledImage(owner: Awaited<ReturnType<typeof current>>) {
  await expect
    .poll(() => owner.evaluate((s) => s.status()), { timeout: UPGRADE_TIMEOUT_MS })
    .toMatchObject({ pending: 0, failed: 0 })
  await expect.poll(() => owner.evaluate(hasJournal), { timeout: UPGRADE_TIMEOUT_MS }).toBe(false)
}

test('an upgrade keeps system edits across reboot until host-bar confirmed retirement with fingerprint revalidation', async ({
  page,
}) => {
  // This ends a hang. Firefox takes about two minutes, and longer on a busy machine.
  test.setTimeout(600_000)
  await open(page)
  const owner = await current(page)
  await expectSettledImage(owner)
  const before = await owner.evaluate(async (s) => {
    const state = await s.status()
    const fs = s.runtime.filesystem
    await fs.writeFile('/home/user/sentinel', 'home')
    const root = await fs.root('/', { symlinks: 'reject' })
    const file = await root.open('.waffle/images/' + state.generation + '/usr/bin/echo', {
      access: 'write',
      truncate: true,
    })
    await file.write(new TextEncoder().encode('original'))
    await file.close()
    await root.sync()
    await root.close()
    const image = s.platform.image
    s.platform.image = {
      ...image,
      id: '1'.repeat(64),
      release: 'test-upgrade',
      units: image.units.filter((unit) => unit.name !== 'jq'),
    }
    return state
  })
  // Fork helpers are fetched by digest and do not belong to a saved generation.
  const requests: string[] = []
  page.on('request', (r) => {
    if (r.url().startsWith(RELEASE_BASE) && !new URL(r.url()).search) requests.push(r.url())
  })
  const initial = await sessionState(page)
  await submit(page, 'reboot')
  await waitForReboot(page, initial.bootId, UPGRADE_TIMEOUT_MS)
  await ready(page)
  const after = await owner.evaluate((s) => s.status())
  expect(after.held).toEqual([before.generation])
  expect(after.generation).not.toEqual(before.generation)
  expect(requests).toEqual([expect.stringMatching(/\/echo\.wasm$/)])
  await command(page, 'echo upgraded', 'upgraded')

  const upgraded = await sessionState(page)
  await submit(page, 'reboot')
  await waitForReboot(page, upgraded.bootId)
  await expect.poll(() => screen(page)).not.toContain('echo upgraded')
  await ready(page)

  // Decline pkg clean via host confirmation bar.
  await submit(page, 'pkg clean')
  const cleanBar = confirmBar(page, 'pkg-clean')
  await expect(cleanBar).toBeVisible({ timeout: 60_000 })
  await cleanBar.locator('[data-action="cancel"]').click()
  await expect(cleanBar).toBeHidden()
  await expect.poll(() => screen(page)).toMatch(/~\n❯$/)
  expect((await owner.evaluate((s) => s.status())).held).toEqual([before.generation])

  // Fingerprint revalidation: tamper held file while confirm bar is open -> retirement must abort!
  const path = '/.waffle/images/' + before.generation
  await submit(page, 'pkg clean')
  await expect(cleanBar).toBeVisible({ timeout: 60_000 })
  await owner.evaluate(async (s, gen) => {
    const root = await s.runtime.filesystem.root('/', { symlinks: 'reject' })
    const file = await root.open(`.waffle/images/${gen}/usr/bin/echo`, {
      access: 'write',
      truncate: true,
    })
    await file.write(new TextEncoder().encode('changed-mid-review'))
    await file.close()
    await root.sync()
    await root.close()
  }, before.generation)
  // Confirming re-scans and hashes the whole held image, which takes several seconds on Firefox.
  await cleanBar.locator('[data-action="confirm"]').click()
  await expect
    .poll(() => screen(page), { timeout: 60_000 })
    .toContain('Files changed. Review them again.')
  expect((await owner.evaluate((s) => s.status())).held).toEqual([before.generation])

  // Copy saved edits, then confirm clean cleanly.
  await command(page, 'cp ' + path + '/usr/bin/echo saved')
  await submit(page, 'pkg clean')
  await expect(cleanBar).toBeVisible({ timeout: 60_000 })
  await cleanBar.locator('[data-action="confirm"]').click()
  await expect(cleanBar).toBeHidden()
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/~\n❯$/)
  expect((await owner.evaluate((s) => s.status())).held).toEqual([])
  expect(
    await owner.evaluate(async (s, heldPath) => {
      const fs = s.runtime.filesystem
      return [
        await fs.readText('/home/user/saved'),
        await fs.readText('/home/user/sentinel'),
        Boolean(await fs.stat(heldPath)),
      ]
    }, path),
  ).toEqual(['changed-mid-review', 'home', false])
})

/** less asks its helper in /usr/libexec which files a pattern names, and a shell runs it. */
async function opensByPattern(page: Page) {
  await submit(page, 'less first')
  await expect.poll(() => screen(page)).toContain('in the first file')
  await page.keyboard.type(':e o*r')
  await page.keyboard.press('Enter')
  await expect.poll(() => screen(page)).toContain('in the other file')
  await page.keyboard.press('q')
  await expect.poll(() => screen(page)).toMatch(/~\n❯$/)
}

test('less opens a file by pattern in a new home and after an upgrade that adds less', async ({
  page,
}) => {
  test.setTimeout(300_000)
  await open(page)
  const owner = await current(page)
  await owner.evaluate(async ({ runtime: { filesystem } }) => {
    await filesystem.writeFile('/home/user/first', 'in the first file\n')
    await filesystem.writeFile('/home/user/other', 'in the other file\n')
  })
  await opensByPattern(page)

  const release = await owner.evaluateHandle((s) => s.platform.image)
  const upgrade = async (id: string, without?: string) => {
    await expectSettledImage(owner)
    await owner.evaluate(
      (s, { image, id, without }) => {
        const units = image.units.filter((unit) => unit.family !== without)
        s.platform.image = { ...image, id: id.repeat(64), units }
      },
      { image: release, id, without },
    )
    const { bootId } = await sessionState(page)
    await submit(page, 'reboot')
    await waitForReboot(page, bootId, UPGRADE_TIMEOUT_MS)
    await ready(page)
  }
  const hasHelper = () =>
    owner.evaluate(async ({ runtime: { filesystem } }) =>
      Boolean(await filesystem.stat('/usr/libexec/lessecho')),
    )
  await upgrade('1', 'less')
  expect(await hasHelper()).toBe(false)
  await upgrade('2')
  expect(await hasHelper()).toBe(true)
  await opensByPattern(page)
  await page.reload()
  await ready(page)
  await opensByPattern(page)
})

test('a workspace with an old default /etc/init.toml gets the new one after a reload', async ({
  page,
}) => {
  test.setTimeout(180_000)
  await open(page, '/', ShellMode.Desktop)
  const readLang = `sh -c 'echo "$LANG"'`
  expect((await runShellCapture(page, readLang)).stdout).toBe('C.UTF-8\n')
  await command(page, 'echo kept > sentinel; sync')
  const owner = await current(page)
  await owner.evaluate(async (s) => {
    const root = await s.runtime.filesystem.root('/', { symlinks: 'reject' })
    const toml = new TextDecoder().decode((await root.readFile('etc/init.toml')).bytes)
    const old = toml.replace(/^LANG = .*\n/m, '').replace(/^TERMCAP = .*$/m, 'TERMCAP = "old"')
    const file = await root.open('etc/init.toml', { access: 'write', truncate: true })
    await file.write(new TextEncoder().encode(old))
    await file.close()
    await root.sync()
    await root.close()
  })

  await page.reload()
  await ready(page)
  expect(await runShellCapture(page, 'printf %s "$TERMCAP"; echo "$LANG"; cat sentinel')).toEqual({
    code: 0,
    stdout: `${DEFAULT_TERMCAP}C.UTF-8\nkept\n`,
    stderr: '',
  })
  await command(page, `export LANG=C; ${readLang}`, 'C')
  await page.keyboard.press('Alt+Shift+Enter')
  await expect(windowFrame(page, 'terminal-2')).toBeVisible()
  await ready(page)
  await command(page, readLang, 'C.UTF-8')
})

test('an /etc the user put in place of the default one survives a reload', async ({ page }) => {
  test.setTimeout(180_000)
  await open(page)
  const copy =
    'cp -r /etc mine && echo edited > mine/motd && mkdir mine/.draft && echo notes > mine/.draft/notes && rm mine/hostname'
  expect((await runShellCapture(page, copy)).code).toBe(0)
  // `/` belongs to root, so the page has to do this part.
  const session = await current(page)
  await session.evaluate(async ({ runtime }) => {
    const root = await runtime.filesystem.root('/')
    try {
      await root.rename('etc', 'etc.old')
      await root.rename('home/user/mine', 'etc')
    } finally {
      await root.close()
    }
  })

  for (const [edit, expected] of [
    ['s/^LANG = .*/LANG = "C"/', 'C'],
    ['/^LANG = /d', 'unset'],
  ]) {
    const save = `sed '${edit}' /etc.old/init.toml > /etc/init.toml && sync && cat /etc/init.toml`
    const before = await runShellCapture(page, save)
    expect(before.code).toBe(0)

    await page.reload()
    await ready(page)
    const read =
      'echo "${LANG-unset}"; cat /etc/motd /etc/.draft/notes /etc/hostname /etc/init.toml'
    expect(await runShellCapture(page, read)).toEqual({
      code: 0,
      stdout: `${expected}\nedited\nnotes\nlocalhost\n${before.stdout}`,
      stderr: '',
    })
  }
})
