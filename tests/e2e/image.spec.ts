import { expect } from '@playwright/test'
import { RELEASE_BASE } from '../../scripts/release-pin'
import { open, current, test, closeSession, TOTAL_PROGRAMS, WorkspaceProfile } from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })
import { command, runShellCapture, screen, submit } from './console'

const payload = (url: URL) => url.href.startsWith(RELEASE_BASE) && /\.(wasm|tgz)$/.test(url.href)
test('warm OPFS remount needs no executable or archive requests, even after clearing caches', async ({
  page,
  context,
}) => {
  test.setTimeout(180_000)
  // Asking again after a failed or stalled request is a retry, not a repeat.
  const requested = new Set<string>()
  const repeated: string[] = []
  page.on('request', (request) => {
    const url = request.url()
    if (!payload(new URL(url))) return
    if (requested.has(url)) repeated.push(url)
    requested.add(url)
  })
  page.on('requestfailed', (request) => requested.delete(request.url()))
  page.on('response', (response) => {
    if (!response.ok()) requested.delete(response.url())
  })
  await open(page)
  const owner = await current(page)
  await owner.evaluate(async (s) => {
    await s.installProgram('python3')
    await s.runtime.filesystem.writeFile('/home/user/sentinel', 'kept')
  })
  await expect
    .poll(async () => (await owner.evaluate((s) => s.status())).installed, { timeout: 120_000 })
    .toBe(TOTAL_PROGRAMS)
  const initial = await owner.evaluate((s) => s.status())
  expect(initial.installed).toBe(initial.total)
  expect(repeated).toEqual([])
  const python = Array.from(requested).filter((url) => /\/python(?:\.wasm|-stdlib\.tgz)$/.test(url))
  expect(python).toHaveLength(2)
  await closeSession(page)
  await page.evaluate(async () => {
    for (const key of await caches.keys()) await caches.delete(key)
  })
  const next = await context.newPage()
  await page.close()
  const blocked: string[] = []
  // Routing disables the HTTP cache. OPFS survives real tab closure.
  await next.route(payload, (route) => {
    blocked.push(route.request().url())
    return route.abort()
  })
  await open(next)
  const fresh = await current(next)
  expect((await fresh.evaluate((s) => s.status())).generation).toBe(initial.generation)
  const pyCheck = await runShellCapture(
    next,
    `python3 -c 'import os,sys,sysconfig,json; p="/usr/bin/ls"; a=os.stat(p); print(json.dumps([a.st_size,a.st_mode&511,a.st_ino==os.stat("/bin/ls").st_ino,list(open(p,"rb").read(4)),sys.executable])); assert sysconfig.get_config_var("HAVE_READLINK")'`,
  )
  expect(pyCheck.code).toBe(0)
  expect(JSON.parse(pyCheck.stdout)).toEqual([
    expect.any(Number),
    0o755,
    true,
    [0, 97, 115, 109],
    '/usr/bin/python3',
  ])
  expect(await fresh.evaluate((s) => s.runtime.filesystem.readText('/home/user/sentinel'))).toBe(
    'kept',
  )
  await command(next, 'cp /bin/ls copy')
  const sha = await runShellCapture(next, 'sha256sum copy /bin/ls')
  expect(sha.code).toBe(0)
  const [a, b] = sha.stdout.trim().split('\n')
  expect(a?.slice(0, 64)).toBe(b?.slice(0, 64))
  await command(next, './copy', 'copy  sentinel')
  for (const path of ['/usr/bin/python', '/usr/bin/python3', '/bin/python3']) {
    const out = await runShellCapture(
      next,
      `${path} -c 'import sys,os; os.execv(sys.executable,[sys.executable,"-c","import json,sysconfig;print(42)"])'`,
    )
    expect(out.code).toBe(0)
    expect(out.stdout).toBe('42\n')
  }
  expect(blocked).toEqual([])
  await closeSession(next)
  await next.close()
})

test('logical cwd follows public directories and survives switches', async ({ page }) => {
  await open(page)
  const owner = await current(page)
  const cd = async (path: string, cwd: string) => {
    await submit(page, 'cd ' + path)
    await expect.poll(() => screen(page)).toContain('cd ' + path + '\n\n' + cwd + ' ❯')
  }
  await cd('/usr', '/usr')
  await owner.evaluate((s) => s.installProgram('ls'))
  await cd('bin', '/usr/bin')
  await owner.evaluate((s) => s.installProgram('python'))
  await submit(page, 'cd "$PWD" && /usr/bin/echo relative')
  await expect.poll(() => screen(page)).toMatch(/relative\n\n\/usr\/bin ❯$/)
  await submit(page, 'pwd')
  await expect.poll(() => screen(page)).toMatch(/pwd\n\/usr\/bin\n\n\/usr\/bin ❯$/)
  await submit(page, 'env')
  await expect.poll(() => screen(page)).toMatch(/PWD=\/usr\/bin[\s\S]*\n\n\/usr\/bin ❯$/)
  for (const path of ['/bin', '/sbin']) await cd(path, path)
  await cd('/usr/local/lib/python3.15', '…/lib/python3.15')
  await cd('/usr/bin/..', '/usr')
  await cd('..', '/')
  await owner.evaluate(async (s) => {
    const root = await s.runtime.filesystem.root('/')
    await root.symlink('/usr/bin', 'home/user/tools')
    await root.close()
  })
  await cd('/home/user/tools', '~/tools')
  await cd('..', '~')
})
