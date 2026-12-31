import { rejects } from 'node:assert/strict'
import { expect, test } from 'bun:test'
import {
  CONTROL,
  CURRENT,
  imagePath,
  IMAGES,
  LEGACY_DIRECTORIES,
  LEGACY_TREES,
  Link,
  Mode,
  STAMP,
  type Image,
} from '../../src/session/catalog'
import {
  decode,
  digest,
  encode,
  names,
  ROOT_OPTIONS,
  rooted,
  stat,
  write,
} from '../../src/session/disk'
import { DEFAULT_INIT_TOML, DEFAULT_TERMCAP, writeEtc } from '../../src/session/etc'
import { Phase } from '../../src/session/state'
import { fixture } from './fixture'

async function seedLegacyWorkspace(
  disk: ReturnType<typeof fixture>['disk'],
  options: { readonly tamperEcho?: boolean; readonly occupySbin?: boolean } = {},
) {
  const signal = new AbortController().signal
  const echoBytes = Uint8Array.of(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 1)
  const echoHash = await digest(echoBytes)
  const oldGen = '11111111-1111-4111-8111-111111111111'
  const manifest = {
    generation: oldGen,
    image: 'a'.repeat(64),
    installed: ['echo'],
    files: [
      { path: '/usr/bin/echo', mode: Mode.Executable, bytes: echoBytes.length, sha256: echoHash },
    ],
    links: [{ path: '/bin/echo', target: '/usr/bin/echo', kind: Link.Hard }],
  }
  await rooted(await disk, async (root) => {
    await root.mkdir(CONTROL, { mode: Mode.Executable })
    await root.mkdir(IMAGES, { mode: Mode.Executable })
    await root.mkdir(imagePath(oldGen), { mode: Mode.Executable })
    for (const dir of LEGACY_DIRECTORIES) {
      await root.mkdir(`${imagePath(oldGen)}/${dir}`, { mode: Mode.Executable })
    }
    const payload = options.tamperEcho ? encode('user-edited-echo') : echoBytes
    await write(root, `${imagePath(oldGen)}/usr/bin/echo`, payload, Mode.Executable, signal)
    await root.link(`${imagePath(oldGen)}/usr/bin/echo`, `${imagePath(oldGen)}/bin/echo`)
    await write(
      root,
      `${imagePath(oldGen)}/${STAMP}`,
      encode(JSON.stringify(manifest)),
      Mode.Data,
      signal,
    )
    await root.symlink(`images/${oldGen}`, CURRENT)
    for (const tree of LEGACY_TREES) {
      await root.symlink(`/${CURRENT}/${tree}`, tree)
    }
    if (options.occupySbin) {
      await write(root, 'sbin', encode('rogue'), Mode.Data, signal)
    }
    await root.sync()
  })
  return { oldGen, echoBytes, echoHash }
}

async function newSbinImage(echoBytes: Uint8Array, echoHash: string): Promise<Image> {
  const initBytes = Uint8Array.of(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 2)
  const initHash = await digest(initBytes)
  return {
    id: 'b'.repeat(64),
    release: 'programs-v0.0.39',
    host: 8,
    units: [
      {
        name: 'echo',
        family: 'coreutils',
        base: true,
        file: {
          path: '/usr/bin/echo',
          mode: Mode.Executable,
          bytes: echoBytes.length,
          sha256: echoHash,
        },
        links: [{ path: '/bin/echo', target: '/usr/bin/echo', kind: Link.Hard }],
        payloads: [],
        receipt: {} as Image['units'][number]['receipt'],
      },
      {
        name: 'init',
        family: 'init',
        base: false,
        file: {
          path: '/sbin/init',
          mode: Mode.Executable,
          bytes: initBytes.length,
          sha256: initHash,
        },
        links: [{ path: '/sbin/reboot', target: '/sbin/init', kind: Link.Hard }],
        payloads: [],
        receipt: {} as Image['units'][number]['receipt'],
      },
    ],
    urls: {
      echo: 'data:application/wasm;base64,' + Buffer.from(echoBytes).toString('base64'),
      init: 'data:application/wasm;base64,' + Buffer.from(initBytes).toString('base64'),
    },
    payloads: {},
  }
}

async function upgradeLegacyWorkspace(options: { tamperEcho?: boolean } = {}) {
  const app = fixture()
  const seeded = await seedLegacyWorkspace(app.disk, options)
  app.platform.image = await newSbinImage(seeded.echoBytes, seeded.echoHash)
  await app.session.open()
  expect(app.session.state.phase).toBe(Phase.Ready)
  const status = await app.session.status()
  return { app, status, oldGen: seeded.oldGen }
}

test('clean pre-/sbin workspace upgrades without falsely holding the old generation', async () => {
  const { app, status, oldGen } = await upgradeLegacyWorkspace()
  expect(status.held).toEqual([])
  expect(status.generation).not.toBe(oldGen)

  await rooted(await app.disk, async (root) => {
    expect(decode(await root.readlink('sbin'))).toBe(`/${CURRENT}/sbin`)
    expect(await stat(root, imagePath(oldGen))).toBeUndefined()
    expect(await stat(root, `${imagePath(status.generation)}/sbin/init`)).toBeDefined()
  })
  await app.session.close()
})

test('edited pre-/sbin workspace upgrades while holding the edited old generation', async () => {
  const { app, status, oldGen } = await upgradeLegacyWorkspace({ tamperEcho: true })
  expect(status.held).toEqual([oldGen])
  await rooted(await app.disk, async (root) => {
    expect(decode(await root.readlink('sbin'))).toBe(`/${CURRENT}/sbin`)
    expect(decode((await root.readFile(`${imagePath(oldGen)}/usr/bin/echo`)).bytes)).toBe(
      'user-edited-echo',
    )
  })
  await app.session.close()
})

test('pre-/sbin workspace with unexpected entry at /sbin fails closed with conflict', async () => {
  const app = fixture()
  const { echoBytes, echoHash } = await seedLegacyWorkspace(app.disk, { occupySbin: true })
  app.platform.image = await newSbinImage(echoBytes, echoHash)

  await app.session.open()
  expect(app.session.state.phase).toBe(Phase.Failed)
  expect(app.session.state.message).toContain('/sbin')
})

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
    await write(root, 'etc/motd', encode('mine\n'), Mode.Data, signal)
    await write(root, 'etc/hostname', Uint8Array.of(0xff), Mode.Data, signal)
  })
  const guest = guestOwned(fs, (name) => name === 'etc/motd')
  await writeEtc(guest, 'programs-v0.0.40', signal)
  await rooted(fs, async (root) => {
    expect(decode((await root.readFile('etc/motd')).bytes)).toBe('mine\n')
    expect(decode((await root.readFile('etc/hostname')).bytes)).toBe('waffle\n')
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
      expect(decode((await root.readFile('etc/hostname')).bytes)).toBe('waffle\n')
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
    expect(decode((await root.readFile('etc/hostname')).bytes)).toBe('waffle\n')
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
