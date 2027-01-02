import { expect } from '@playwright/test'
import { runShellCapture } from './console'
import { current, open, test, WorkspaceProfile } from './workspace'

test.describe('cold install dedupe', () => {
  test.use({ workspaceProfile: WorkspaceProfile.Cold })

  test('base, family and alias requests join committed installs', async ({ page }) => {
    test.setTimeout(180_000)
    await open(page)
    const owner = await current(page)
    await owner.evaluate(async (s) => {
      await Promise.all(
        ['base', 'diffutils', '/bin/python3', 'python3'].map((name) => s.installProgram(name)),
      )
    })
    const list = await owner.evaluate((s) => s.listPrograms())
    expect(list.find((unit) => unit.name === 'python')?.aliases).toEqual([
      '/usr/bin/python3',
      '/bin/python3',
    ])
    expect(
      list
        .filter((unit) => ['diffutils', 'coreutils', 'python'].includes(unit.package))
        .every((unit) => unit.state.kind === 'installed'),
    ).toBe(true)
  })

  test('a new home has sed, grep and find', async ({ page }) => {
    test.setTimeout(180_000)
    await open(page)
    const owner = await current(page)
    await owner.evaluate((s) => s.runtime.filesystem.writeFile('/home/user/data', 'alpha\nbeta\n'))
    for (const [line, stdout] of [
      ['sed s/beta/gamma/ data', 'alpha\ngamma\n'],
      ['grep beta data', 'beta\n'],
      ['find . -name data', './data\n'],
    ] as const) {
      expect(await runShellCapture(page, line)).toEqual({ code: 0, stdout, stderr: '' })
    }
  })
})

test('prepared bytes in home need execute permission', async ({ page }) => {
  await open(page)
  const owner = await current(page)
  await owner.evaluate(async ({ platform, runtime }) => {
    const echoUrl = platform.image.urls['echo']!
    const response = await fetch(echoUrl)
    const bytes = new Uint8Array(await response.arrayBuffer())
    await runtime.filesystem.writeFile('/home/user/raw', bytes, { mode: 0o644 })
  })
  const denied = await runShellCapture(page, './raw')
  expect(denied.code).toBe(126)
  await owner.evaluate((s) => s.runtime.filesystem.chmod('/home/user/raw', 0o755))
  const ok = await runShellCapture(page, './raw "raw guest"')
  expect(ok).toEqual({ code: 0, stdout: 'raw guest\n', stderr: '' })
})

test('captured shell streams preserve exact search, filter and xargs bytes', async ({ page }) => {
  test.setTimeout(180_000)
  await open(page)
  const owner = await current(page)
  await owner.evaluate(async ({ runtime: { filesystem } }) => {
    await filesystem.writeFile('/home/user/data', 'alpha\nbeta\n')
    await filesystem.writeFile('/home/user/json', '{"n":42}')
  })
  for (const [cmd, stdout] of [
    ['rg alpha data', 'alpha\n'],
    ['grep beta data', 'beta\n'],
    ['sed s/beta/gamma/ data', 'alpha\ngamma\n'],
    ['jq .n json', '42\n'],
    ['diff data data', ''],
  ] as const) {
    const result = await runShellCapture(page, cmd)
    expect(result).toEqual({ code: 0, stdout, stderr: '' })
  }
  const xargsResult = await runShellCapture(page, "printf 'maple    syrup\\n' | xargs")
  expect(xargsResult).toEqual({ code: 0, stdout: 'maple syrup\n', stderr: '' })
})
