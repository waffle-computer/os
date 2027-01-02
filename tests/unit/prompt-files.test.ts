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
