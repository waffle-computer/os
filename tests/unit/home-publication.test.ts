import { rejects } from 'node:assert/strict'
import { afterEach, expect, test } from 'bun:test'
import { Errno, VfsErrnoError, type RootedFilesystem } from '@waffle-os/runtime'
import { decode, encode, names, rooted, stat } from '../../src/session/disk'
import { initializeHome } from '../../src/session/home/initialize'
import { homeDisk, initialEntries } from './home-disk'

const initial = { path: '.config/btop/btop.conf', text: 'theme_background = False\n' }
const file = 'home/user/' + initial.path
const disks: Awaited<ReturnType<typeof homeDisk>>[] = []

afterEach(async () => {
  for (const disk of disks.splice(0)) await disk.dispose()
})

async function workspace() {
  const disk = await homeDisk()
  disks.push(disk)
  const { fs } = disk
  const controller = new AbortController()
  const inspect = <T>(work: (root: RootedFilesystem) => Promise<T>) => rooted(fs, work)
  const start = (path = initial.path) => initializeHome(fs, { ...initial, path }, controller.signal)
  const entries = async () => (await inspect((root) => names(root, '.'))).toSorted()
  const read = () => inspect(async (root) => decode((await root.readFile(file)).bytes))
  function intercept(wrap: (root: RootedFilesystem) => void) {
    const open = fs.root
    fs.root = async (...args) => {
      const root = await open(...args)
      wrap(root)
      return root
    }
  }
  return { fs, start, controller, inspect, entries, read, intercept, lose: disk.lose }
}

test('fresh disk publishes a complete home, then leaves edits and deletions alone', async () => {
  const { fs, start, entries, inspect, read } = await workspace()
  expect(await start()).toBe(true)
  expect(await entries()).toEqual(initialEntries)
  await inspect(async (root) => {
    for (const dir of ['home', 'home/user', 'home/user/.config', 'home/user/.config/btop']) {
      const mode = dir.includes('.config') ? 0o700 : 0o755
      expect(await stat(root, dir)).toMatchObject({ kind: 'directory', mode })
    }
    expect(await names(root, 'home')).toEqual(['user'])
    expect((await names(root, 'home/user')).toSorted()).toEqual(['.bashrc', '.config'])
    expect(await names(root, 'home/user/.config')).toEqual(['btop'])
    expect(await names(root, 'home/user/.config/btop')).toEqual(['btop.conf'])
    expect(await stat(root, file)).toMatchObject({ kind: 'file', mode: 0o600 })
    expect((await root.readFile(file)).bytes).toEqual(encode(initial.text))
  })
  await fs.writeFile('/' + file, 'user edit')
  expect(await start()).toBe(false)
  expect(await read()).toBe('user edit')
  await inspect(async (root) => {
    await root.mkdir('.waffle')
    expect(decode((await root.readFile('home/user/.bashrc')).bytes)).toContain('/etc/bashrc')
    await root.unlink('home/user/.bashrc')
    await root.unlink('home/user/.config', { recursive: true })
  })
  expect(await start()).toBe(false)
  expect(await inspect((root) => names(root, 'home/user'))).toEqual([])
})

test.each(['home/user/existing', '.waffle', 'unfamiliar', 'home/user/.config-abandoned'])(
  'preserves an existing /%s and skips initialization',
  async (path) => {
    const { fs, start, entries, inspect } = await workspace()
    await fs.mkdirp('/' + path)
    const before = await entries()
    expect(await start()).toBe(false)
    expect(await entries()).toEqual(before)
    expect(await inspect((root) => names(root, path))).toEqual([])
  },
)

test('does not follow a preexisting home symlink', async () => {
  const { start, inspect } = await workspace()
  await inspect(async (root) => {
    await root.unlink('home', { recursive: true })
    await root.symlink('/tmp', 'home')
  })
  expect(await start()).toBe(false)
  expect(await inspect((root) => root.readlink('home'))).toEqual(encode('/tmp'))
})

test('refuses ambiguous mount points and propagates storage errors before mkdir', async () => {
  const { start, intercept, entries } = await workspace()
  let damaged = false
  intercept((root) => {
    const read = root.stat.bind(root)
    root.stat = async (path, options) => {
      if (path !== 'run') return read(path, options)
      if (damaged) throw new VfsErrnoError(Errno.EIO, 'unreadable')
      return read('.', options)
    }
  })
  expect(await start()).toBe(false)
  damaged = true
  await rejects(start(), /unreadable/)
  expect(await entries()).toEqual(initialEntries)
})

test('refuses unsafe configuration names before staging', async () => {
  const { start, entries } = await workspace()
  for (const path of ['/etc/profile', '.config/../outside', '.config//file', '.config/x/..']) {
    await rejects(start(path), /Invalid default/)
  }
  expect(await entries()).toEqual(initialEntries)
})

test('a bad write is caught before publication and only the owned draft is discarded', async () => {
  const { fs, start, entries, inspect } = await workspace()
  const write = fs.writeFile
  fs.writeFile = (path, _, options) => write(path, initial.text.toUpperCase(), options)
  await rejects(start(), /Unexpected workspace entry/)
  expect(await entries()).toEqual(initialEntries)
  expect(await inspect((root) => names(root, 'home/user'))).toEqual([])
  fs.writeFile = write
  expect(await start()).toBe(true)
})

test('cancellation during staging leaves no live profile and a retry preserves the orphan', async () => {
  const { fs, start, controller, inspect } = await workspace()
  const mkdir = fs.mkdirp
  fs.mkdirp = async (path) => {
    await mkdir(path)
    controller.abort(new Error('cancelled'))
  }
  await rejects(start(), /cancelled/)
  const before = await inspect((root) => names(root, 'home/user'))
  expect(before).toHaveLength(1)
  expect(await inspect((root) => stat(root, 'home/user/.config'))).toBeUndefined()
  expect(await initializeHome(fs, initial, new AbortController().signal)).toBe(false)
  expect(await inspect((root) => names(root, 'home/user'))).toEqual(before)
})

test('losing ownership forbids both publication and cleanup', async () => {
  const { fs, start, inspect, lose } = await workspace()
  const write = fs.writeFile
  fs.writeFile = async (...args) => {
    await write(...args)
    lose()
  }
  await rejects(start(), /Lost ownership/)
  const after = await inspect((root) => names(root, 'home/user'))
  expect(after).not.toContain('.config')
  expect(after).toHaveLength(1)
})

test('publication leaves a competing user startup script in place', async () => {
  const { fs, start, intercept, inspect } = await workspace()
  const path = 'home/user/.bashrc'
  const script = 'PS1=mine\n'
  intercept((root) => {
    const rename = root.rename.bind(root)
    root.rename = async (...args) => {
      if (args[1] === path) await fs.writeFile('/' + path, script, { exclusive: true })
      await rename(...args)
    }
  })
  await rejects(start(), { errno: Errno.EEXIST })
  expect(await start()).toBe(false)
  expect(await inspect(async (root) => decode((await root.readFile(path)).bytes))).toBe(script)
  expect(await inspect((root) => stat(root, 'home/user/.config'))).toBeUndefined()
})

test('no-replace rename cannot replace a competing empty profile directory', async () => {
  const { start, intercept, inspect } = await workspace()
  intercept((root) => {
    const rename = root.rename.bind(root)
    root.rename = async (...args) => {
      if (args[1] === 'home/user/.config') await root.mkdir('home/user/.config')
      await rename(...args)
    }
  })
  await rejects(start(), { errno: Errno.EEXIST })
  expect(await inspect((root) => names(root, 'home/user/.config'))).toEqual([])
  expect(await start()).toBe(false)
})

function afterProfileRename(root: RootedFilesystem, effect: () => void) {
  const rename = root.rename.bind(root)
  root.rename = async (...args) => {
    await rename(...args)
    if (args[1] === 'home/user/.config') effect()
  }
}

test('a lost rename response never rolls back the published home', async () => {
  const { start, intercept, read } = await workspace()
  intercept((root) => {
    afterProfileRename(root, () => {
      throw new Error('reply lost')
    })
  })
  await rejects(start(), /reply lost/)
  expect(await start()).toBe(false)
  expect(await read()).toBe(initial.text)
})

test('requires durable publication and preserves the home after a sync failure', async () => {
  const { start, intercept, read } = await workspace()
  intercept((root) => {
    root.sync = async () => ({ kind: 'volatile', throughMutation: 0n })
  })
  await rejects(start(), /durable save/)
  expect(await start()).toBe(false)
  expect(await read()).toBe(initial.text)
})

test('an unrecognized non-UTF-8 entry also disqualifies the disk', async () => {
  const { start, inspect } = await workspace()
  const name = Uint8Array.of(0xff)
  await inspect((root) => root.mkdir(name))
  expect(await start()).toBe(false)
  expect(await inspect((root) => root.stat(name))).toMatchObject({ kind: 'directory' })
})

test('never adopts or removes a symlink found at the draft name', async () => {
  const { start, intercept, inspect } = await workspace()
  let link = ''
  intercept((root) => {
    const read = root.stat.bind(root)
    root.stat = async (path, options) => {
      if (!String(path).startsWith('home/user/.config-')) return read(path, options)
      link = String(path)
      await root.symlink('/tmp', path)
      return read(path, options)
    }
  })
  await rejects(start(), /Unexpected workspace entry/)
  expect(await inspect((root) => root.readlink(link))).toEqual(encode('/tmp'))
  expect(await inspect((root) => names(root, 'tmp'))).toEqual([])
})

test.each([{ uid: 0 }, { gid: 0 }, { mode: 0o644 }])(
  'rejects incorrect file metadata %j before publication',
  async (change) => {
    const { start, intercept, entries } = await workspace()
    intercept((root) => {
      const read = root.stat.bind(root)
      root.stat = async (path, options) => {
        const entry = await read(path, options)
        return entry.kind === 'file' ? { ...entry, ...change } : entry
      }
    })
    await rejects(start(), /Unexpected workspace entry/)
    expect(await entries()).toEqual(initialEntries)
  },
)

test('cancellation after rename prevents sync and preserves the completed home', async () => {
  const { start, controller, intercept, read } = await workspace()
  intercept((root) => {
    afterProfileRename(root, () => controller.abort(new Error('cancelled')))
    root.sync = async () => {
      throw new Error('unexpected sync')
    }
  })
  await rejects(start(), /cancelled/)
  expect(await read()).toBe(initial.text)
})

test('ownership loss while syncing cannot report success or remove the home', async () => {
  const { lose, start, intercept, read } = await workspace()
  intercept((root) => {
    const sync = root.sync.bind(root)
    root.sync = async () => {
      const result = await sync()
      lose()
      return result
    }
  })
  await rejects(start(), /Lost ownership/)
  expect(await read()).toBe(initial.text)
})

test('a new home gets an editable Bash startup file even without a program profile', async () => {
  const { fs, inspect, controller } = await workspace()
  expect(await initializeHome(fs, undefined, controller.signal)).toBe(true)
  expect(await inspect((root) => names(root, 'home/user'))).toEqual(['.bashrc'])
  expect(await inspect((root) => stat(root, 'home/user/.bashrc'))).toMatchObject({
    uid: 1000,
    gid: 1000,
    mode: 0o600,
  })
})

test('a refused bashrc write leaves a blank home eligible for another first open', async () => {
  const { fs, start, inspect } = await workspace()
  const write = fs.writeFile
  fs.writeFile = async (path, content, options) => {
    if (path.endsWith('/.bashrc')) throw new Error('write refused')
    return write(path, content, options)
  }
  await rejects(start(), /write refused/)
  expect(await inspect((root) => names(root, 'home/user'))).toEqual([])
  fs.writeFile = write
  expect(await start()).toBe(true)
})
