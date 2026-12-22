import { expect } from '@playwright/test'
import { RELEASE_BASE } from '../../scripts/release-pin'
import { command, runShellCapture } from './console'
import { holdAsset } from './held-asset'
import { closeSession, current, open, test, type Fixture, WorkspaceProfile } from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })

async function moveGrep(s: Fixture, options: { deletePython: boolean }) {
  const { generation } = await s.status()
  const base = '.waffle/images/' + generation
  const path = base + '/usr/bin/grep'
  const root = await s.runtime.filesystem.root('/', { symlinks: 'reject' })
  try {
    await root.rename(path, 'home/user/search')
    await root.unlink(base + '/bin/grep')
    const python = s.platform.image.units.find((unit) => unit.name === 'python')!
    if (options.deletePython) await root.unlink(base + python.file.path)
    else {
      const replacement = await root.open(path, { access: 'write', create: true, exclusive: true })
      await replacement.write(new TextEncoder().encode('mine'))
      await replacement.close()
    }
    const moved = await root.stat('home/user/search')
    return { generation, path, moved }
  } finally {
    await root.close()
  }
}

test('a new tab repairs missing Python and serves a pending program moved out of the image', async ({
  page,
  context,
}) => {
  test.setTimeout(180_000)
  const grep = await holdAsset(page, '**/grep.wasm')
  const archive = await holdAsset(page, '**/python-stdlib.tgz')
  try {
    await open(page)
    const owner = await current(page)
    const { moved } = await owner.evaluate(moveGrep, { deletePython: true })
    expect(moved.pending).toBe(true)
    await closeSession(page)
    const next = await context.newPage()
    await page.close()
    await open(next)
    const fresh = await current(next)
    await fresh.evaluate((s) => s.installProgram('grep'))
    expect(await runShellCapture(next, 'echo moved | ./search moved')).toMatchObject({
      code: 0,
      stdout: 'moved\n',
    })
    const after = await fresh.evaluate((s) => s.runtime.filesystem.stat('/home/user/search'))
    expect(after?.ino).toBe(Number(moved.ino))
    expect(await runShellCapture(next, 'python3 -c "import os; print(os.name)"')).toMatchObject({
      code: 0,
      stdout: 'posix\n',
    })
    await closeSession(next)
    await next.close()
  } finally {
    grep.release()
    archive.release()
  }
})

test('a library switch holds a user replacement and installs a fresh grep', async ({ page }) => {
  test.setTimeout(180_000)
  const grep = await holdAsset(page, '**/grep.wasm')
  const archive = await holdAsset(page, '**/python-stdlib.tgz')
  try {
    await open(page)
    const owner = await current(page)
    const original = await owner.evaluate(moveGrep, { deletePython: false })
    expect(original.moved.pending).toBe(true)
    grep.release()
    await owner.evaluate((s) => s.installProgram('grep'))
    archive.release()
    await owner.evaluate((s) => s.installProgram('python'))
    await expect
      .poll(() => owner.evaluate((s) => s.status()), { timeout: 120_000 })
      .toMatchObject({
        pending: 0,
        failed: 0,
        held: [original.generation],
      })
    expect(
      await owner.evaluate((s, path) => s.runtime.filesystem.readText('/' + path), original.path),
    ).toBe('mine')
    expect(await runShellCapture(page, 'echo ok | ./search ok | /bin/grep ok')).toMatchObject({
      code: 0,
      stdout: 'ok\n',
    })
  } finally {
    grep.release()
    archive.release()
  }
})

test('a command downloads its program while four held downloads take every background place', async ({
  page,
}) => {
  test.setTimeout(180_000)
  const needed = /\/(?:init|hostctl|dash|bash|ls|cat|echo|clear|grep)\.wasm$/
  const release = Promise.withResolvers<void>()
  const held = new Set<string>()
  await page.route(
    (url) => url.href.startsWith(RELEASE_BASE) && !needed.test(url.pathname),
    async (route) => {
      held.add(route.request().url())
      await release.promise
      await route.continue()
    },
  )
  try {
    await open(page)
    await expect.poll(() => held.size).toBe(4)
    await command(page, 'echo match | grep match', 'match')
    // Another one is asked for only once a held download has given up and left its place.
    expect(held.size).toBe(4)
  } finally {
    release.resolve()
  }
})
