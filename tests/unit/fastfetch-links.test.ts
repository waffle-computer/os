import { expect, test } from 'bun:test'
import { Errno, VfsErrnoError, type RootedFilesystem } from '@waffle-os/runtime'
import {
  CONTROL,
  CURRENT,
  FASTFETCH,
  FASTFETCH_CONFIG_MOUNT,
  FASTFETCH_CONFIG_PATH,
  Mode,
  PYTHON,
} from '../../src/session/catalog'
import { decode, encode, Kind, names, owned, rooted, stat, write } from '../../src/session/disk'
import { Phase } from '../../src/session/state'
import { fixture } from './fixture'
import { fastfetchImage } from './fixtures/fastfetch'
import { dualFamilyImage } from './fixtures/payloads'
import { intercept } from './fixtures/publication'

const ETC = 'etc'
const XDG = 'etc/xdg'
const MOUNT = FASTFETCH_CONFIG_MOUNT.slice(1)
const PROFILE = FASTFETCH_CONFIG_PATH.slice(1)
const TARGET = '/' + CURRENT + FASTFETCH_CONFIG_PATH
const BOM_TARGET = '\uFEFF' + TARGET
const HOME = 'home/user'
const PENDING = CONTROL + '/pending'
const signal = new AbortController().signal
const directory = { mode: Mode.Executable, recursive: true }
type App = ReturnType<typeof fixture>

function twoPackages() {
  const profile = fastfetchImage()
  const { image } = dualFamilyImage({ id: 'a' })
  return fixture({
    ...profile,
    units: profile.units.concat(image.units),
    payloads: { ...profile.payloads, ...image.payloads },
    urls: { ...profile.urls, ...image.urls },
  })
}

async function remount(app: App, expectedPhase: Phase = Phase.Ready) {
  await app.session.close()
  await app.session.open()
  expect(app.session.state.phase).toBe(expectedPhase)
}

async function expectSettled(app: App, generation: string) {
  await rooted(await app.disk, async (root) => {
    expect(await stat(root, PENDING)).toBeUndefined()
    expect(decode(await root.readlink(CURRENT))).toBe('images/' + generation)
  })
}

function trackProfileAccess(app: App) {
  const paths: string[] = []
  const open = app.fs.root
  app.fs.root = async (base, options) => {
    if (base === '/' + ETC || base.startsWith('/' + XDG)) paths.push(base)
    return open(base, options)
  }
  intercept(app.fs, (root) => {
    const read = root.stat.bind(root)
    root.stat = async (path, options) => {
      if (String(path).startsWith(XDG)) paths.push(String(path))
      return read(path, options)
    }
  })
  return paths
}

test.each([
  { existing: false, pending: false },
  { existing: true, pending: false },
  { existing: true, pending: true },
])(
  'unrelated switches never inspect or remove a Fastfetch link %j',
  async ({ existing, pending }) => {
    const app = pending ? twoPackages() : fixture(dualFamilyImage({ id: 'a' }).image)
    const disk = await app.disk
    const before = await rooted(disk, async (root) => {
      if (!existing) return
      await root.mkdir(MOUNT, directory)
      await root.symlink(TARGET, PROFILE)
      return (await stat(root, PROFILE))!.version
    })
    const paths = trackProfileAccess(app)
    try {
      await app.session.open()
      await app.session.installProgram(PYTHON)
      app.platform.image = dualFamilyImage({ id: 'b' }).image
      await remount(app)
      expect(paths).toEqual([])
      expect((await rooted(disk, (root) => stat(root, PROFILE)))?.version).toEqual(before)
    } finally {
      await app.session.close()
    }
  },
)

test('an unknown journal suffix cannot authorize profile cleanup', async () => {
  const app = fixture(dualFamilyImage({ id: 'a' }).image)
  const disk = await app.disk
  try {
    await app.session.open()
    const { generation } = await app.session.status()
    await app.session.close()
    const intent = crypto.randomUUID() + '/' + generation + '/unknown'
    await rooted(disk, (root) => root.symlink(intent, PENDING))
    const paths = trackProfileAccess(app)
    await app.session.open()
    expect(app.session.state.phase).toBe(Phase.Failed)
    expect(app.session.state.message).toContain(PENDING)
    expect(await rooted(disk, (root) => root.readlink(PENDING))).toEqual(encode(intent))
    expect(paths).toEqual([])
  } finally {
    await app.session.close()
  }
})

test('only the profile link moves with the image, leaving siblings and the home override in place', async () => {
  const text = '{"modules":["host"]}'
  const app = fixture(fastfetchImage(text))
  const { session, platform } = app
  const disk = await app.disk
  const home = HOME + '/.config/fastfetch'
  const sibling = MOUNT + '/local.jsonc'
  try {
    await session.open()
    await rooted(disk, async (root) => {
      expect(await stat(root, XDG)).toBeUndefined()
      await root.mkdir(home, directory)
      await write(root, home + '/config.jsonc', encode('own'), Mode.Data, signal)
    })
    await session.installProgram(FASTFETCH)
    const before = await session.status()
    await rooted(disk, async (root) => {
      expect(owned(await stat(root, XDG), Kind.Directory, Mode.Executable)).toBe(true)
      expect(owned(await stat(root, MOUNT), Kind.Directory, Mode.Executable)).toBe(true)
      expect(owned(await stat(root, PROFILE), Kind.Link)).toBe(true)
      expect(await root.readlink(PROFILE)).toEqual(encode(TARGET))
      await write(root, sibling, encode('sibling'), Mode.Data, signal)
    })
    await remount(app)
    await expectSettled(app, before.generation)
    const guest = await disk.root('/')
    try {
      expect(decode((await guest.readFile(PROFILE)).bytes)).toBe(text)
    } finally {
      await guest.close()
    }
    platform.image = dualFamilyImage({ id: 'b' }).image
    await remount(app)
    await rooted(disk, async (root) => {
      expect(await stat(root, PROFILE)).toBeUndefined()
      expect(decode((await root.readFile(sibling)).bytes)).toBe('sibling')
      expect(decode((await root.readFile(home + '/config.jsonc')).bytes)).toBe('own')
    })
  } finally {
    await session.close()
  }
})

// The disk fixture writes as root. Supply guest ownership on either a workspace or a nested handle.
function guestOwns(app: App, path: string) {
  const open = app.fs.root
  app.fs.root = async (base, options) => {
    const root = await open(base, options)
    const read = root.stat.bind(root)
    root.stat = async (name, opts) => {
      const entry = await read(name, opts)
      const full = name === '.' ? base : [base.slice(1), name].filter(Boolean).join('/')
      if (full !== path && full !== '/' + path) return entry
      return { ...entry, uid: 1000, gid: 1000 }
    }
    return root
  }
}

test('a user-owned /etc masks installation and verification without changing its contents', async () => {
  const app = fixture(fastfetchImage())
  const disk = await app.disk
  try {
    await app.session.open()
    guestOwns(app, ETC)
    await rooted(disk, (root) => root.symlink('/home/user', XDG))
    await app.session.installProgram(FASTFETCH)
    const { generation } = await app.session.status()
    await remount(app)
    await expectSettled(app, generation)
    await rooted(disk, async (root) => {
      expect(decode(await root.readlink(XDG))).toBe('/home/user')
      expect(await names(root, HOME)).toEqual([])
    })
  } finally {
    await app.session.close()
  }
})

type Collision = readonly [string, string, (root: RootedFilesystem) => Promise<void>]
const conflicts: readonly Collision[] = [
  ['symlink parent', XDG, (root) => root.symlink('/home/user', XDG)],
  ['file parent', MOUNT, (root) => write(root, MOUNT, encode('local'), Mode.Data, signal)],
  ['private parent', MOUNT, (root) => root.mkdir(MOUNT, { mode: Mode.Private })],
  ['regular file', PROFILE, (root) => write(root, PROFILE, encode('edited'), Mode.Data, signal)],
  ['wrong target', PROFILE, (root) => root.symlink('/home/user', PROFILE)],
  ['leading byte order mark', PROFILE, (root) => root.symlink(BOM_TARGET, PROFILE)],
  ['foreign directory', MOUNT, (root) => root.mkdir(MOUNT, directory)],
  ['foreign link', PROFILE, (root) => root.symlink(TARGET, PROFILE)],
]

test.each(conflicts)(
  'a %s blocks only Fastfetch and survives recovery',
  async (label, path, seed) => {
    const app = twoPackages()
    const { session } = app
    const disk = await app.disk
    try {
      await session.open()
      const { generation } = await session.status()
      const original = await rooted(disk, async (root) => {
        await root.mkdir(path.slice(0, path.lastIndexOf('/')), directory)
        await seed(root)
        return (await stat(root, path))!.version
      })
      if (label.startsWith('foreign')) guestOwns(app, path)
      const error = await session.installProgram(FASTFETCH).catch((cause: unknown) => cause)
      expect(error).toEqual(new Error('Unexpected workspace entry at /' + path))
      await expectSettled(app, generation)
      await session.installProgram(PYTHON)
      const next = await session.status()
      expect(next.generation).not.toBe(generation)
      await remount(app)
      await expectSettled(app, next.generation)
      await rooted(disk, async (root) => {
        expect((await stat(root, path))!.version).toEqual(original)
        expect(await names(root, HOME)).toEqual([])
      })
    } finally {
      await session.close()
    }
  },
)

test.each([ETC, XDG, MOUNT])(
  'moving /%s after its ownership check prevents publication',
  async (path) => {
    const app = fixture(fastfetchImage())
    const disk = await app.disk
    const open = app.fs.root
    try {
      await app.session.open()
      const { generation } = await app.session.status()
      await rooted(disk, (root) => root.mkdir(path, directory))
      app.fs.root = async (base, options) => {
        const root = await open(base, options)
        if (base === '/' + path) replaceAfterCheck(app, root, path)
        return root
      }
      const error = await app.session.installProgram(FASTFETCH).catch((cause: unknown) => cause)
      expect(error).toBeInstanceOf(Error)
      await expectSettled(app, generation)
      await rooted(disk, async (root) => {
        expect(await names(root, path)).toEqual([])
        expect(await stat(root, 'moved/' + PROFILE.slice(path.length + 1))).toBeUndefined()
      })
    } finally {
      await app.session.close()
    }
  },
)

function replaceAfterCheck(app: App, root: RootedFilesystem, path: string) {
  const read = root.stat.bind(root)
  root.stat = async (name, options) => {
    const entry = await read(name, options)
    if (name !== '.') return entry
    root.stat = read
    await rooted(await app.disk, async (workspace) => {
      await workspace.rename(path, 'moved')
      await workspace.mkdir(path, directory)
    })
    return entry
  }
}

test.each([BOM_TARGET, '/home/user'])(
  'a selected link changed to %s blocks reset and reopening',
  async (target) => {
    const app = fixture(fastfetchImage())
    const { session, events } = app
    const disk = await app.disk
    const readProfileLink = () => rooted(disk, (root) => root.readlink(PROFILE))
    try {
      await session.open()
      await session.installProgram(FASTFETCH)
      await rooted(disk, async (root) => {
        await root.unlink(PROFILE)
        await root.symlink(target, PROFILE)
      })
      await session.resetHome()
      expect(session.state.resetFailed).toBe(true)
      expect(await readProfileLink()).toEqual(encode(target))
      expect(events).not.toContain('unlink home/user true')
      await remount(app, Phase.Failed)
      expect(session.state.message).toContain(FASTFETCH_CONFIG_PATH)
      expect(await readProfileLink()).toEqual(encode(target))
    } finally {
      await session.close()
    }
  },
)

async function interruptPublication(app: App) {
  await app.session.open()
  const { generation } = await app.session.status()
  intercept(app.fs, (root) => {
    const create = root.symlink.bind(root)
    root.symlink = async (target, name) => {
      await create(target, name)
      if (target === TARGET) void app.session.close()
    }
  })
  const error = await app.session.installProgram(FASTFETCH).catch((cause: unknown) => cause)
  expect(error).toBeInstanceOf(Error)
  await app.session.close()
  await rooted(await app.disk, async (root) => {
    expect(await stat(root, PENDING)).toBeDefined()
    expect(await root.readlink(PROFILE)).toEqual(encode(TARGET))
  })
  return generation
}

function replaceBeforeUnlink(root: RootedFilesystem) {
  const unlink = root.unlink.bind(root)
  root.unlink = async (name, options) => {
    if (name !== 'config.jsonc') return unlink(name, options)
    await root.rename(name, 'before')
    await write(root, 'config.jsonc', encode('replacement'), Mode.Data, signal)
    return unlink(name, options)
  }
}

test.each([false, true])(
  'rollback after interruption, with concurrent replacement = %s',
  async (replace) => {
    const app = twoPackages()
    try {
      const generation = await interruptPublication(app)
      if (replace) intercept(app.fs, replaceBeforeUnlink)
      await app.session.open()
      await expectSettled(app, generation)
      await app.session.installProgram(PYTHON)
      await remount(app)
      await rooted(await app.disk, async (root) => {
        if (!replace) return expect(await stat(root, PROFILE)).toBeUndefined()
        expect(decode((await root.readFile(PROFILE)).bytes)).toBe('replacement')
        expect(await root.readlink(MOUNT + '/before')).toEqual(encode(TARGET))
      })
    } finally {
      await app.session.close()
    }
  },
)

function failProfileRemoval(root: RootedFilesystem) {
  const unlink = root.unlink.bind(root)
  root.unlink = async (name, options) => {
    if (name === 'config.jsonc') throw new VfsErrnoError(Errno.EIO)
    return unlink(name, options)
  }
}

test('a storage fault while retiring the profile leaves the journal for the next boot', async () => {
  const app = twoPackages()
  try {
    const generation = await interruptPublication(app)
    const open = app.fs.root
    intercept(app.fs, failProfileRemoval)
    await app.session.open()
    expect(app.session.state.phase).toBe(Phase.Failed)
    expect(await rooted(await app.disk, (root) => stat(root, PENDING))).toBeDefined()
    app.fs.root = open
    await remount(app)
    await expectSettled(app, generation)
    expect(await rooted(await app.disk, (root) => stat(root, PROFILE))).toBeUndefined()
  } finally {
    await app.session.close()
  }
})
