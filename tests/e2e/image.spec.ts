import { expect } from '@playwright/test'
import { open, current, test, closeSession } from './workspace'
import { command, screen, submit } from './console'

const payload = /^https:\/\/packages\.waffleos\.dev\/v1\/program-releases\/.+\.(wasm|tgz)$/
test('warm OPFS remount needs no guest requests, even after clearing caches', async ({
  page,
  context,
}) => {
  test.setTimeout(180_000)
  const requests: string[] = []
  page.on('request', (request) => {
    if (payload.test(request.url())) requests.push(request.url())
  })
  await open(page)
  const owner = await current(page)
  const initial = await owner.evaluate(async (s) => {
    await s.installProgram('python3')
    await s.runtime.filesystem.writeFile('/home/user/sentinel', 'kept')
    return s.status()
  })
  expect(initial.installed).toBe(initial.total)
  expect(new Set(requests).size).toBe(requests.length)
  expect(requests.filter((url) => /\/python(?:\.wasm|-stdlib\.tgz)$/.test(url))).toHaveLength(2)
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
  const result = await fresh.evaluate(async (s) => {
    const fs = s.runtime.filesystem
    const script =
      'import os,sys,sysconfig,json; p="/usr/bin/ls"; a=os.stat(p); print(json.dumps([a.st_size,a.st_mode&511,a.st_ino==os.stat("/bin/ls").st_ino,list(open(p,"rb").read(4)),sys.executable])); assert sysconfig.get_config_var("HAVE_READLINK")'
    const out = await s.runCaptured('python3', ['-c', script])
    return {
      exit: out.exit,
      stdout: new TextDecoder().decode(out.stdout.bytes),
      sentinel: await fs.readText('/home/user/sentinel'),
    }
  })
  expect(result.exit).toMatchObject({ code: 0 })
  expect(result.sentinel).toBe('kept')
  expect(JSON.parse(result.stdout)).toEqual([
    expect.any(Number),
    0o755,
    true,
    [0, 97, 115, 109],
    '/usr/bin/python3',
  ])
  await command(next, 'cp /bin/ls copy')
  const hashes = await fresh.evaluate(async (s) =>
    new TextDecoder().decode((await s.runCaptured('sha256sum', ['copy', '/bin/ls'])).stdout.bytes),
  )
  const [a, b] = hashes.trim().split('\n')
  expect(a?.slice(0, 64)).toBe(b?.slice(0, 64))
  await command(next, './copy', 'copy  sentinel')
  for (const path of [
    '/usr/bin/python',
    '/usr/bin/python3',
    '/bin/python3',
    '/cross-build/wasm32-wasip1/python.wasm',
  ]) {
    const code =
      'import sys,os; os.execv(sys.executable,[sys.executable,"-c","import json,sysconfig;print(42)"])'
    expect(
      await fresh.evaluate(
        async (s, { path, code }) =>
          new TextDecoder().decode((await s.runCaptured(path, ['-c', code])).stdout.bytes),
        { path, code },
      ),
    ).toBe('42\n')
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
    await expect.poll(() => screen(page)).toContain('cd ' + path + '\n' + cwd + ' $')
  }
  await cd('/usr', '/usr')
  await owner.evaluate((s) => s.installProgram('ls'))
  await cd('bin', '/usr/bin')
  await owner.evaluate((s) => s.installProgram('python'))
  await submit(page, './echo relative')
  await expect.poll(() => screen(page)).toMatch(/relative\n\/usr\/bin \$$/)
  await submit(page, 'pwd')
  await expect.poll(() => screen(page)).toMatch(/pwd\n\/usr\/bin\n\/usr\/bin \$$/)
  await submit(page, 'env')
  await expect.poll(() => screen(page)).toMatch(/PWD=\/usr\/bin[\s\S]*\n\/usr\/bin \$$/)
  for (const path of ['/bin', '/Lib', '/cross-build']) await cd(path, path)
  await cd('/usr/bin/..', '/usr')
  await cd('..', '/')
  await owner.evaluate(async (s) => {
    const root = await s.runtime.filesystem.root('/')
    await root.symlink('/usr/bin', 'home/user/tools')
    await root.close()
  })
  await cd('/home/user/tools', '/home/user/tools')
  await cd('..', '~')
  for (const path of ['missing/..', '/usr/bin/ls/..', '/.waffle/images/private'])
    await command(page, 'cd ' + path, 'Not a directory: ' + path)
})
