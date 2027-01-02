import { rejects } from 'node:assert/strict'
import { expect, test } from 'bun:test'
import { Mode } from '../../src/session/catalog'
import { decode, encode, names, ROOT_OPTIONS, rooted, stat, write } from '../../src/session/disk'
import { DEFAULT_INIT_TOML, DEFAULT_TERMCAP, writeEtc } from '../../src/session/etc'
import { ERROR_MARK, INPUT_MARK, PROMPT_MARK } from '../../src/session/terminals/prompt'
import { fixture } from './fixture'

test('writeEtc writes the default /etc files', async () => {
  const app = fixture()
  const fs = await app.disk
  const signal = new AbortController().signal

  await writeEtc(fs, 'programs-v0.0.39', signal)
  await rooted(fs, async (root) => {
    expect(decode((await root.readFile('etc/init.toml')).bytes)).toBe(DEFAULT_INIT_TOML)
    expect(decode((await root.readFile('etc/hostname')).bytes)).toBe('localhost\n')
    expect(decode((await root.readFile('etc/passwd')).bytes)).toContain('user:x:1000:1000:')
    expect(decode((await root.readFile('etc/group')).bytes)).toContain('user:x:1000:')
    expect(decode((await root.readFile('etc/os-release')).bytes)).toContain('programs-v0.0.39')
    expect(decode((await root.readFile('etc/profile')).bytes)).toContain('/etc/bashrc')
    expect(decode((await root.readFile('etc/profile')).bytes)).not.toContain('export PS1')
    const bashrc = decode((await root.readFile('etc/bashrc')).bytes)
    expect(bashrc).toContain('PS1=')
    expect(bashrc).not.toContain('export PS1')
    expect(bashrc).toContain(PROMPT_MARK + '%s\\a\\n')
    expect(bashrc).toContain(`('${INPUT_MARK}' '${ERROR_MARK}')`)
    expect(bashrc).toContain('\\e]133;B\\a\\]')
    expect(decode((await root.readFile('etc/inputrc')).bytes)).toContain(
      '"\\e[27;2;13~": accept-line\n',
    )
    const welcome = decode((await root.readFile('etc/motd')).bytes)
    expect(welcome).toContain('~ is your home in this browser.')
    expect(welcome).toContain('pkg list')
    expect(welcome).toContain('status')
    expect(welcome).not.toContain('Files')
    expect(welcome).not.toContain('pkg install')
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

/** The disk fixture writes as root. This view gives the user the entries that `owns` picks. */
function guestOwned(
  fs: Awaited<ReturnType<typeof fixture>['disk']>,
  owns: (name: string) => boolean,
) {
  const open: typeof fs.root = async (path, options) => {
    const root = await fs.root(path, options)
    const read = root.stat.bind(root)
    root.stat = async (name, opts) => {
      const entry = await read(name, opts)
      return owns(String(name)) ? { ...entry, uid: 1000, gid: 1000 } : entry
    }
    return root
  }
  return { root: open }
}

test('writeEtc keeps a default file the user owns and updates the ones root owns', async () => {
  const app = fixture()
  const fs = await app.disk
  const signal = new AbortController().signal
  await rooted(fs, async (root) => {
    await root.mkdir('etc', { mode: Mode.Executable })
    await write(root, 'etc/.draft', encode('unfinished notes'), Mode.Data, signal)
    await write(root, 'etc/motd', encode('mine\n'), Mode.Data, signal)
    await write(root, 'etc/init.toml', encode('custom init\n'), Mode.Data, signal)
    await write(root, 'etc/bashrc', encode('PS1=mine\n'), Mode.Data, signal)
    await write(root, 'etc/hostname', Uint8Array.of(0xff), Mode.Data, signal)
  })
  const guest = guestOwned(fs, (name) =>
    ['etc/.draft', 'etc/motd', 'etc/init.toml', 'etc/bashrc'].includes(name),
  )
  await writeEtc(guest, 'programs-v0.0.40', signal, true)
  await writeEtc(guest, 'programs-v0.0.40', signal, false)
  await rooted(fs, async (root) => {
    expect(decode((await root.readFile('etc/.draft')).bytes)).toBe('unfinished notes')
    expect(decode((await root.readFile('etc/motd')).bytes)).toBe('mine\n')
    expect(decode((await root.readFile('etc/init.toml')).bytes)).toBe('custom init\n')
    expect(decode((await root.readFile('etc/bashrc')).bytes)).toBe('PS1=mine\n')
    expect(decode((await root.readFile('etc/hostname')).bytes)).toBe('localhost\n')
  })
})

test.each(['guest', 'root'])(
  'writeEtc restores a missing default beside a .draft directory owned by %s',
  async (owner) => {
    const fs = await fixture().disk
    const { signal } = new AbortController()
    await rooted(fs, async (root) => {
      await root.mkdir('etc/.draft', { mode: Mode.Executable, recursive: true })
      await write(root, 'etc/.draft/notes', encode('keep me'), Mode.Data, signal)
    })
    const guest = guestOwned(
      fs,
      (name) => name === 'etc' || (owner === 'guest' && name.startsWith('etc/.draft')),
    )
    await writeEtc(guest, 'programs-v0.0.40', signal)
    await rooted(fs, async (root) => {
      expect(decode((await root.readFile('etc/.draft/notes')).bytes)).toBe('keep me')
      expect(decode((await root.readFile('etc/hostname')).bytes)).toBe('localhost\n')
      expect(await stat(root, 'etc/hostname')).toMatchObject({ uid: 0, gid: 0, mode: Mode.Data })
    })
  },
)

test('writeEtc keeps guest drafts and leaves no scratch after a failed repair and retry', async () => {
  const fs = await fixture().disk
  const { signal } = new AbortController()
  await writeEtc(fs, 'programs-v0.0.40', signal)
  await rooted(fs, async (root) => {
    await root.unlink('etc/hostname')
    await write(root, 'etc/.draft', encode('unfinished notes'), Mode.Data, signal)
    await write(root, 'etc/.draft-copy', encode('copy'), Mode.Data, signal)
  })
  const guest = guestOwned(fs, (name) => ['etc', 'etc/.draft', 'etc/.draft-copy'].includes(name))
  const interrupted = await guest.root('/', ROOT_OPTIONS)
  const stop = async () => {
    throw new Error('interrupted before publication')
  }
  interrupted.rename = stop
  interrupted.replaceFile = stop
  await rejects(
    writeEtc({ root: async () => interrupted }, 'programs-v0.0.40', signal),
    /interrupted before publication/,
  )
  expect(await rooted(fs, (root) => stat(root, 'etc/hostname'))).toBeUndefined()
  await writeEtc(guest, 'programs-v0.0.40', signal)
  await rooted(fs, async (root) => {
    expect(decode((await root.readFile('etc/.draft')).bytes)).toBe('unfinished notes')
    expect(decode((await root.readFile('etc/hostname')).bytes)).toBe('localhost\n')
    expect(decode((await root.readFile('etc/.draft-copy')).bytes)).toBe('copy')
    expect((await names(root, 'etc')).filter((name) => name.startsWith('.draft-'))).toEqual([
      '.draft-copy',
    ])
  })
})

test('writeEtc names a directory in place of a default file', async () => {
  const path = 'etc/motd'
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
  expect(env.PATH).toBe('/usr/bin:/bin:/usr/sbin:/sbin')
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
