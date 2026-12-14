import { expect } from '@playwright/test'
import { command, screen, submit } from './console'
import { current, open, ready, test } from './workspace'

test('an upgrade keeps system edits across reboot until confirmed retirement', async ({ page }) => {
  test.setTimeout(180_000)
  await open(page)
  const owner = await current(page)
  const before = await owner.evaluate(async (s) => {
    await s.installProgram('python')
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
  const requests: string[] = []
  page.on('request', (r) => {
    if (/\.(tgz|wasm)$/.test(r.url())) requests.push(r.url())
  })
  await submit(page, 'reboot')
  await expect.poll(() => screen(page)).toContain('test-upgrade')
  await expect.poll(() => owner.evaluate((s) => s.state.phase), { timeout: 120_000 }).toBe('ready')
  await ready(page)
  const after = await owner.evaluate((s) => s.status())
  expect(after.held).toEqual([before.generation])
  expect(after.generation).not.toEqual(before.generation)
  expect(requests).toEqual([expect.stringMatching(/\/echo-.+\.wasm$/)])
  await command(page, 'echo upgraded', 'upgraded')
  await submit(page, 'reboot')
  await expect.poll(() => screen(page)).not.toContain('echo upgraded')
  await expect.poll(() => screen(page)).toContain('Saved system edits')
  await ready(page)
  await submit(page, 'pkg clean')
  await expect.poll(() => screen(page), { timeout: 120_000 }).toContain('Discard these originals')
  await submit(page, 'n')
  await ready(page)
  const path = '/.waffle/images/' + before.generation
  await command(page, 'cp ' + path + '/usr/bin/echo saved')
  await submit(page, 'pkg clean')
  await expect
    .poll(() => screen(page), { timeout: 120_000 })
    .toMatch(/after copying your edits\? \[y\/N\]$/)
  await submit(page, 'yes')
  await expect.poll(() => owner.evaluate((s) => s.state.phase), { timeout: 120_000 }).toBe('ready')
  await ready(page)
  expect((await owner.evaluate((s) => s.status())).held).toEqual([])
  expect(
    await owner.evaluate(async (s, path) => {
      const fs = s.runtime.filesystem
      return [
        await fs.readText('/home/user/saved'),
        await fs.readText('/home/user/sentinel'),
        Boolean(await fs.stat(path)),
      ]
    }, path),
  ).toEqual(['original', 'home', false])
})
