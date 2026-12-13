import { expect } from '@playwright/test'
import { readdirSync } from 'node:fs'
import { current, open, test, type Fixture } from './workspace'

const exited = { kind: 'exited', code: 0 }

async function capture(session: Fixture, argv: readonly string[]) {
  const result = await session.runCaptured(argv[0]!, argv.slice(1))
  const decoder = new TextDecoder()
  return {
    exit: result.exit,
    stdout: decoder.decode(result.stdout.bytes),
    stderr: decoder.decode(result.stderr.bytes),
  }
}

test('boot registers guests and first exec fetches only the requested programs', async ({
  page,
}) => {
  test.setTimeout(180_000)
  const assets: string[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (/^\/assets\/(ghostty-vt|bridge|canvas-compose(-scalar)?)-.*\.wasm$/.test(path)) return
    if (/\.wasm$|python-stdlib|python-blobs/.test(path)) assets.push(path)
  })
  await open(page)
  const owner = await current(page)
  const list = await owner.evaluate((s) => s.listPrograms())
  expect(list).toHaveLength(40)
  expect(list.every((entry) => entry.state.kind === 'registered')).toBe(true)
  expect(list.find((entry) => entry.name === 'python')).toMatchObject({
    package: 'python',
    aliases: ['/usr/bin/python3', '/bin/python3'],
  })
  expect(assets).toEqual([])
  await owner.evaluate((s) => s.runtime.filesystem.writeFile('/home/user/note', 'hi'))
  expect(await owner.evaluate(capture, ['ls'])).toMatchObject({
    exit: exited,
    stdout: 'note\n',
    stderr: '',
  })
  expect(assets).toEqual([expect.stringMatching(/^\/assets\/ls-.*\.wasm$/)])

  const command = ['python3', '-c', 'import json; print(json.dumps({"ok": 42}))']
  expect(await owner.evaluate(capture, command)).toMatchObject({
    exit: exited,
    stdout: '{"ok": 42}\n',
    stderr: '',
  })
  expect(assets).toContain('/python-stdlib.json')
  expect(assets.some((url) => url.startsWith('/python-blobs/'))).toBe(true)
  expect(assets.filter((url) => /python-.*\.wasm$/.test(url))).toHaveLength(1)
  const before = assets.length
  await owner.evaluate(async (s) => {
    await s.installProgram('python3', '/bin')
    await s.installProgram('python3', '/usr/bin')
    await s.installProgram('python')
  })
  expect(assets).toHaveLength(before)
  expect(
    await owner.evaluate(({ runtime: { programs } }) =>
      ['/bin/python3', '/usr/bin/python3'].every(
        (alias) => programs.get(alias) === programs.get('/usr/bin/python'),
      ),
    ),
  ).toBe(true)
})

test('diff warms one executable and diffutils warms the whole package', async ({ page }) => {
  await open(page)
  const owner = await current(page)
  const states = () =>
    owner.evaluate((s) =>
      s
        .listPrograms()
        .filter((entry) => entry.package === 'diffutils')
        .map((entry) => [entry.name, entry.state.kind]),
    )
  await owner.evaluate((s) => s.installProgram('diff'))
  expect(await states()).toEqual([
    ['diff', 'loaded'],
    ['cmp', 'registered'],
  ])
  await owner.evaluate((s) => s.installProgram('diffutils'))
  expect(await states()).toEqual([
    ['diff', 'loaded'],
    ['cmp', 'loaded'],
  ])
})

test('raw Preview 1 bytes in home need execute permission', async ({ page }) => {
  await open(page)
  const owner = await current(page)
  const echo = readdirSync('dist/assets').find((file) => /^echo-.*\.wasm$/.test(file))
  expect(echo).toBeDefined()
  await owner.evaluate(async ({ runtime }, file) => {
    const response = await fetch(`/assets/${file}`)
    const bytes = new Uint8Array(await response.arrayBuffer())
    await runtime.filesystem.writeFile('/home/user/raw', bytes, { mode: 0o644 })
  }, echo)
  expect(await owner.evaluate(capture, ['./raw'])).toMatchObject({
    exit: { kind: 'start-failed', error: 'EACCES' },
  })
  await owner.evaluate((s) => s.runtime.filesystem.chmod('/home/user/raw', 0o755))
  expect(await owner.evaluate(capture, ['./raw', 'raw guest'])).toMatchObject({
    exit: exited,
    stdout: 'raw guest\n',
    stderr: '',
  })
})

test('package controls retry the same registered handle after a failed request', async ({
  page,
}) => {
  await open(page)
  await page.route('**/assets/jq-*.wasm', (route) => route.fulfill({ status: 404 }), { times: 1 })
  await page.getByRole('button', { name: 'Packages' }).click()
  const row = page.getByRole('listitem').filter({ hasText: 'jq' })
  await row.getByRole('button', { name: 'Install' }).click()
  await expect(row).toContainText('error')
  await row.getByRole('button', { name: 'Retry' }).click()
  await expect(row).toContainText('loaded')
  await page.getByRole('button', { name: 'Done' }).click()
  await expect(page.getByRole('dialog')).toBeHidden()
})

test('captured streams preserve exact search, filter and xargs bytes', async ({ page }) => {
  await open(page)
  const owner = await current(page)
  await owner.evaluate(async ({ runtime: { filesystem } }) => {
    await filesystem.writeFile('/home/user/data', 'alpha\nbeta\n')
    await filesystem.writeFile('/home/user/json', '{"n":42}')
  })
  for (const [args, stdout] of [
    [['rg', 'alpha', 'data'], 'alpha\n'],
    [['grep', 'beta', 'data'], 'beta\n'],
    [['sed', 's/beta/gamma/', 'data'], 'alpha\ngamma\n'],
    [['jq', '.n', 'json'], '42\n'],
    [['diff', 'data', 'data'], ''],
  ] as const) {
    const result = await owner.evaluate(capture, args)
    expect(result).toMatchObject({ exit: exited, stdout, stderr: '' })
  }
  const result = await owner.evaluate(async (s) => {
    const stdin = new TextEncoder().encode('maple    syrup\n')
    const { exit, stdout, stderr } = await s.runCaptured('xargs', [], { stdin })
    return { exit, stdout: Array.from(stdout.bytes), stderr: Array.from(stderr.bytes) }
  })
  expect(result).toMatchObject({
    exit: exited,
    stdout: Array.from(new TextEncoder().encode('maple syrup\n')),
    stderr: [],
  })
})
