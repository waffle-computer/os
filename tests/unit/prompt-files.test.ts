import { rejects } from 'node:assert/strict'
import { afterEach, expect, test } from 'bun:test'
import { type Image, PYTHON } from '../../src/session/catalog'
import { rooted } from '../../src/session/disk'
import { ShellPrompt } from '../../src/session/terminals/prompt'
import { promptFiles } from '../../src/session/terminals/prompt-files'
import { homeDisk } from './home-disk'

const ESCAPE = '\x1b'
const disks: Awaited<ReturnType<typeof homeDisk>>[] = []
const lifetimes: AbortController[] = []
afterEach(async () => {
  for (const lifetime of lifetimes.splice(0)) lifetime.abort()
  for (const disk of disks.splice(0)) await disk.dispose()
})

async function setup() {
  const disk = await homeDisk()
  disks.push(disk)
  const lifetime = new AbortController()
  lifetimes.push(lifetime)
  return { fs: disk.fs, lifetime }
}

test('a late open closes without lending the handle to a retired boot', async () => {
  const { fs, lifetime } = await setup()
  const root = await fs.root('/home/user')
  const opening = Promise.withResolvers<typeof root>()
  const files = promptFiles({ root: () => opening.promise }, lifetime.signal)
  lifetime.abort()
  opening.resolve(root)
  await rejects(files)
  await rejects(root.stat('.'))
})

test('repository pointers and symlinks cannot expose files outside Home', async () => {
  const { fs, lifetime } = await setup()
  await fs.writeFile('/etc/outside', 'outside')
  await rooted(fs, (root) => root.symlink('/etc/outside', 'home/user/link'))
  const files = await promptFiles(fs, lifetime.signal)
  expect(await files.readFile('/home/user/../../etc/outside')).toBeUndefined()
  expect(await files.lookup('/home/user2')).toBeUndefined()
  await rejects(files.readFile('/home/user/link'))
  const link = await files.lookup('/home/user/link')
  expect(link).toMatchObject({ kind: 'symlink', target: '/etc/outside' })
})

test('new edits defer a lookup and a retired command never borrows the filesystem', async () => {
  const { fs, lifetime } = await setup()
  const events: string[] = []
  const boot = new ShellPrompt(
    {
      root: (...args) => {
        events.push('open')
        return fs.root(...args)
      },
    },
    { units: [] },
    lifetime.signal,
  )
  const retired = new AbortController()
  const pending = Promise.withResolvers<void>()
  const request = {
    cwd: '/home/user',
    columns: 80,
    rows: 24,
    signal: retired.signal,
    lastEdit() {
      events.push('typing')
      pending.resolve()
      return performance.now()
    },
    update() {
      events.push('stale')
    },
  }
  boot.render(request)
  await pending.promise
  retired.abort()
  const painted = Promise.withResolvers<void>()
  boot.render({
    ...request,
    signal: lifetime.signal,
    lastEdit() {
      events.push('idle')
      return 0
    },
    update: () => painted.resolve(),
  })
  await painted.promise
  expect(events).toEqual(['typing', 'idle', 'open'])
}, 30_000)

test('a command can retire a large listing while another terminal finishes its own prompt', async () => {
  const { fs, lifetime } = await setup()
  const cwd = '/home/user/project'
  await fs.mkdirp(cwd)
  await fs.mkdirp('/home/user/other')
  await fs.writeFile('/home/user/other/pyproject.toml', '')
  for (let i = 0; i < 100; i++) await fs.writeFile(cwd + '/file-' + i, '')
  const boot = new ShellPrompt(fs, { units: [{ name: PYTHON }] } as Image, lifetime.signal)
  const command = new AbortController()
  const scanning = Promise.withResolvers<void>()
  let editing = false
  boot.render({
    cwd,
    columns: 80,
    rows: 24,
    signal: command.signal,
    lastEdit() {
      if (editing) {
        scanning.resolve()
        return performance.now()
      }
      editing = true
      return 0
    },
    update() {},
  })
  await scanning.promise
  const other = Promise.withResolvers<void>()
  boot.render({
    cwd: '/home/user/other',
    columns: 80,
    rows: 24,
    signal: lifetime.signal,
    lastEdit: () => 0,
    update(text) {
      if (text.includes('Python')) other.resolve()
    },
  })
  await other.promise
  command.abort()
}, 30_000)

test('one live request combines an unborn branch, operation, untracked files and Python', async () => {
  const { fs, lifetime } = await setup()
  const cwd = '/home/user/$(touch BAD)'
  await fs.mkdirp(cwd + '/.git/refs/heads')
  await fs.writeFile(cwd + '/.git/config', '[core]\nrepositoryformatversion = 0\n')
  await fs.writeFile(cwd + '/.git/HEAD', 'ref: refs/heads/$(id)-`date`\n')
  await fs.writeFile(cwd + '/.git/MERGE_HEAD', 'merge')
  await fs.writeFile(cwd + '/pyproject.toml', '[project]\n')
  const boot = new ShellPrompt(fs, { units: [{ name: PYTHON }] } as Image, lifetime.signal)
  const done = Promise.withResolvers<string>()
  const results: string[] = []
  boot.render({
    cwd,
    columns: 100,
    rows: 20,
    signal: lifetime.signal,
    lastEdit: () => 0,
    update(text) {
      const line = text.replace(new RegExp(ESCAPE + '\\[[0-9;]+m', 'g'), '')
      results.push(line)
      if (line.includes('[?]') && line.includes('Python v3.15')) done.resolve(line)
    },
  })
  const line = await done.promise
  expect(line).toContain('$(touch BAD) on ⎇ $(id)-`date` (MERGING) [?] via Python v3.15')
  expect(results.every((value) => !value.includes('\n'))).toBe(true)
}, 30_000)

test('a refused hash batch can retry the file with the remaining allowance', async () => {
  const { fs, lifetime } = await setup()
  const file = '/home/user/large'
  await fs.writeFile(file, 'abc')
  const files = await promptFiles(fs, lifetime.signal)
  await rejects(files.readFile(file, { maxBytes: 2 }), {
    name: 'FileSizeLimitError',
    path: file,
    size: 3,
    maxBytes: 2,
  })
  expect(await files.readFile(file, { maxBytes: 3 })).toEqual(new TextEncoder().encode('abc'))
})
