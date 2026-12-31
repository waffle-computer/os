import { expect } from '@playwright/test'
import { RELEASE_BASE } from '../../scripts/release-pin'
import { DEFAULT_TERMCAP } from '../../src/session/etc'
import { ShellMode } from '../../src/wm'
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
  // Count program downloads only. The runtime also fetches its own Wasm tool at the first fork.
  const requests: string[] = []
  page.on('request', (r) => {
    if (r.url().startsWith(RELEASE_BASE)) requests.push(r.url())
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
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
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
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/~ \$$/)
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

test('clean pre-/sbin workspace upgrades on reboot without falsely holding old generation', async ({
  page,
}) => {
  test.setTimeout(180_000)
  await open(page)
  const owner = await current(page)
  await owner.evaluate((s) => s.installProgram('python'))
  await expectSettledImage(owner)
  const oldGen = await owner.evaluate(async (s) => {
    const state = await s.status()
    const fs = s.runtime.filesystem
    const root = await fs.root('/', { symlinks: 'reject' })
    // Simulate a clean pre-/sbin generation: remove /sbin symlink and remove /sbin dir & init from old manifest.
    const genDir = `.waffle/images/${state.generation}`
    const manifestBytes = (await root.readFile(`${genDir}/manifest.json`)).bytes
    const manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as {
      generation: string
      image: string
      installed: string[]
      files: { path: string }[]
      links: { path: string; target: string }[]
      payloads: Record<string, string>
    }
    const legacyManifest = {
      ...manifest,
      image: '2'.repeat(64),
      installed: manifest.installed.filter((name) => name !== 'init'),
      files: manifest.files.filter((file) => !file.path.startsWith('/sbin/')),
      links: manifest.links.filter(
        (link) => !link.path.startsWith('/sbin/') && !link.target.startsWith('/sbin/'),
      ),
    }
    for (const rel of [
      `${genDir}/usr/bin/reboot`,
      `${genDir}/usr/bin/poweroff`,
      `${genDir}/usr/bin/halt`,
      `${genDir}/usr/bin/sync`,
      `${genDir}/sbin/reboot`,
      `${genDir}/sbin/poweroff`,
      `${genDir}/sbin/halt`,
      `${genDir}/sbin/init`,
    ]) {
      await root.unlink(rel).catch(() => {})
    }
    await root.rmdir(`${genDir}/sbin`)
    const file = await root.open(`${genDir}/manifest.json`, { access: 'write', truncate: true })
    await file.write(new TextEncoder().encode(JSON.stringify(legacyManifest)))
    await file.close()
    await root.unlink('sbin')
    await root.sync()
    await root.close()
    return state.generation
  })

  await page.reload()
  await ready(page)
  const fresh = await current(page)
  const after = await fresh.evaluate((s) => s.status())
  expect(after.generation).not.toBe(oldGen)
  expect(after.held).toEqual([])
  await command(page, 'echo MIGRATED_OK', 'MIGRATED_OK')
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
  const swap = [
    'cp -r /etc mine',
    'echo edited > mine/motd',
    'mkdir mine/.draft',
    'echo notes > mine/.draft/notes',
    'rm mine/hostname',
    'mv /etc /etc.old',
    'mv mine /etc',
  ].join(' && ')
  expect((await runShellCapture(page, `${swap} && sync`)).code).toBe(0)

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
      stdout: `${expected}\nedited\nnotes\nwaffle\n${before.stdout}`,
      stderr: '',
    })
  }
})
