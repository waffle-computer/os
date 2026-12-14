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

test('base, family and alias requests join committed installs', async ({ page }) => {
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

test('prepared bytes in home need execute permission', async ({ page }) => {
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
