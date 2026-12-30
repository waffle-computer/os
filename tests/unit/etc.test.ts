import { expect, test } from 'bun:test'
import { Mode } from '../../src/session/catalog'
import { decode, encode, rooted, stat, write } from '../../src/session/disk'
import { DEFAULT_INIT_TOML, DEFAULT_TERMCAP, writeEtc } from '../../src/session/etc'
import { fixture } from './fixture'

test('writeEtc writes the default /etc files', async () => {
  const app = fixture()
  const fs = await app.disk
  const signal = new AbortController().signal

  await writeEtc(fs, 'programs-v0.0.39', signal)
  await rooted(fs, async (root) => {
    expect(decode((await root.readFile('etc/init.toml')).bytes)).toBe(DEFAULT_INIT_TOML)
    expect(decode((await root.readFile('etc/hostname')).bytes)).toBe('waffle\n')
    expect(decode((await root.readFile('etc/passwd')).bytes)).toContain('user:x:1000:1000:')
    expect(decode((await root.readFile('etc/group')).bytes)).toContain('user:x:1000:')
    expect(decode((await root.readFile('etc/os-release')).bytes)).toContain('programs-v0.0.39')
    expect(decode((await root.readFile('etc/profile')).bytes)).toContain('/etc/bashrc')
    expect(decode((await root.readFile('etc/profile')).bytes)).not.toContain('export PS1')
    expect(decode((await root.readFile('etc/bashrc')).bytes)).toContain('PS1=')
    expect(decode((await root.readFile('etc/bashrc')).bytes)).not.toContain('export PS1')
    expect(decode((await root.readFile('etc/inputrc')).bytes)).toContain(
      '"\\e[27;2;13~": accept-line\n',
    )
    expect(decode((await root.readFile('etc/motd')).bytes)).toContain('pkg list')
  })
})

test('a new release replaces its default /etc files and leaves the rest of /etc alone', async () => {
  const app = fixture()
  const fs = await app.disk
  const signal = new AbortController().signal
  await writeEtc(fs, 'programs-v0.0.39', signal)
  await rooted(fs, async (root) => {
    await root.unlink('etc/init.toml')
    await write(root, 'etc/init.toml', encode('old default\n'), Mode.Data, signal)
    await write(root, 'etc/.draft', encode('interrupted'), Mode.Data, signal)
    await write(root, 'etc/other', encode('kept\n'), Mode.Data, signal)
  })

  await writeEtc(fs, 'programs-v0.0.40', signal)
  const versions = () =>
    rooted(fs, async (root) => {
      const files = ['etc/init.toml', 'etc/os-release', 'etc/motd', 'etc/other']
      return Promise.all(files.map(async (path) => (await root.stat(path)).version))
    })
  await rooted(fs, async (root) => {
    expect(decode((await root.readFile('etc/init.toml')).bytes)).toBe(DEFAULT_INIT_TOML)
    expect(decode((await root.readFile('etc/os-release')).bytes)).toContain('programs-v0.0.40')
    expect(decode((await root.readFile('etc/other')).bytes)).toBe('kept\n')
    expect(await stat(root, 'etc/.draft')).toBeUndefined()
  })

  const before = await versions()
  await writeEtc(fs, 'programs-v0.0.40', signal)
  expect(await versions()).toEqual(before)
})

test('writeEtc keeps a default file the user owns and updates the ones root owns', async () => {
  const app = fixture()
  const fs = await app.disk
  const signal = new AbortController().signal
  await rooted(fs, async (root) => {
    await root.mkdir('etc', { mode: Mode.Executable })
    await write(root, 'etc/.draft', encode('unfinished notes'), Mode.Data, signal)
    await write(root, 'etc/motd', encode('mine\n'), Mode.Data, signal)
    await write(root, 'etc/init.toml', encode('custom init\n'), Mode.Data, signal)
    await write(root, 'etc/hostname', Uint8Array.of(0xff), Mode.Data, signal)
  })
  const open: typeof fs.root = async (path, options) => {
    const root = await fs.root(path, options)
    const stat = root.stat.bind(root)
    root.stat = async (name, opts) => {
      const entry = await stat(name, opts)
      if (name === 'etc/.draft' || name === 'etc/motd' || name === 'etc/init.toml')
        return { ...entry, uid: 1000, gid: 1000 }
      return entry
    }
    return root
  }

  await writeEtc({ root: open }, 'programs-v0.0.40', signal, true)
  await writeEtc({ root: open }, 'programs-v0.0.40', signal, false)
  await rooted(fs, async (root) => {
    expect(decode((await root.readFile('etc/.draft')).bytes)).toBe('unfinished notes')
    expect(decode((await root.readFile('etc/motd')).bytes)).toBe('mine\n')
    expect(decode((await root.readFile('etc/init.toml')).bytes)).toBe('custom init\n')
    expect(decode((await root.readFile('etc/hostname')).bytes)).toBe('waffle\n')
  })
})

test('writeEtc stages beside a directory that the user keeps at its draft path', async () => {
  const app = fixture()
  const fs = await app.disk
  const { signal } = new AbortController()
  const notes = 'etc/.draft/notes'
  await rooted(fs, async (root) => {
    await root.mkdir('etc/.draft', { mode: Mode.Executable, recursive: true })
    await write(root, notes, encode('mine'), Mode.Data, signal)
  })
  const open: typeof fs.root = async (path, options) => {
    const root = await fs.root(path, options)
    const stat = root.stat.bind(root)
    root.stat = async (name, opts) => {
      const entry = await stat(name, opts)
      return name === 'etc/.draft' ? { ...entry, uid: 1000, gid: 1000 } : entry
    }
    return root
  }

  await writeEtc({ root: open }, 'programs-v0.0.40', signal)
  await rooted(fs, async (root) => {
    expect(decode((await root.readFile(notes)).bytes)).toBe('mine')
    expect(decode((await root.readFile('etc/hostname')).bytes)).toBe('waffle\n')
  })
})

test.each(['etc/.draft', 'etc/motd'])('writeEtc names a directory at %s', async (path) => {
  const app = fixture()
  const fs = await app.disk
  await rooted(fs, (root) => root.mkdir(path, { mode: Mode.Executable, recursive: true }))
  const signal = new AbortController().signal
  const caught = await writeEtc(fs, 'programs-v0.0.40', signal).catch((error: unknown) => error)
  expect(caught).toEqual(new Error(`Unexpected workspace entry at /${path}`))
})

test('login Bash searches only system directories and owns the interactive prompt', () => {
  const { env, console } = Bun.TOML.parse(DEFAULT_INIT_TOML) as {
    env: Record<string, string>
    console: { command: string[] }
  }
  expect(console.command).toEqual(['/bin/bash', '--login'])
  expect(env.PATH).toBe('/usr/bin:/bin:/sbin')
  expect(env.PS1).toBeUndefined()
})

test('init.toml defaults to UTF-8 without setting locale categories', () => {
  const { env } = Bun.TOML.parse(DEFAULT_INIT_TOML) as { env: Record<string, string> }
  expect(env.LANG).toBe('C.UTF-8')
  expect(Object.keys(env).filter((key) => key.startsWith('LC_'))).toEqual([])
})

test('init.toml carries the terminal entry unchanged and within the termcap limit', () => {
  const { env } = Bun.TOML.parse(DEFAULT_INIT_TOML) as { env: Record<string, string> }
  expect(env.TERMCAP).toBe(DEFAULT_TERMCAP)
  expect(DEFAULT_TERMCAP.length).toBeLessThanOrEqual(1023)
  expect(DEFAULT_TERMCAP).toMatch(/^xterm-256color\|xterm:([^:\n]+:)+$/)
})

test('writeEtc rejects a symlink at /etc', async () => {
  const app = fixture()
  const fs = await app.disk
  const signal = new AbortController().signal
  await rooted(fs, async (root) => {
    await root.symlink('/tmp', 'etc')
  })
  let caught: unknown
  try {
    await writeEtc(fs, 'programs-v0.0.39', signal)
  } catch (error) {
    caught = error
  }
  expect(caught).toEqual(new Error('Unexpected workspace entry at /etc'))
})
