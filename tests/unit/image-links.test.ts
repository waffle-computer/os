import { expect, test } from 'bun:test'
import { HOST_INTERFACE, RELEASE_TAG } from '../../scripts/release-pin'
import {
  CURRENT,
  type Image,
  Mode,
  OPTIONAL_TREES,
  TREES,
  validImageMountPath,
  validImagePaths,
  ZONES,
} from '../../src/session/catalog'
import { decode, encode, Kind, rooted, stat, write } from '../../src/session/disk'
import { Phase } from '../../src/session/state'
import { fixture } from './fixture'
import { makeUnit } from './fixtures/program-unit'

const signal = new AbortController().signal

test('time zones survive installation, image switch, cleanup and home reset', async () => {
  const { disk, session, platform } = fixture()
  const fs = await disk
  const marker = ZONES + '/example'
  await rooted(fs, async (root) => {
    await root.mkdir(ZONES, { mode: Mode.Executable, recursive: true })
    await write(root, marker, encode('zones'), Mode.Data, signal)
  })
  const check = () =>
    rooted(fs, async (root) => {
      expect((await root.stat('usr', { follow: false })).kind).toBe(Kind.Directory)
      expect(decode((await root.readFile(marker)).bytes)).toBe('zones')
      for (const path of TREES) {
        expect(decode(await root.readlink(path))).toBe('/' + CURRENT + '/' + path)
      }
    })
  try {
    await session.open()
    const first = await session.status()
    await check()
    await session.close()
    platform.image = { ...platform.image, id: 'a'.repeat(64) }
    await session.open()
    const second = await session.status()
    expect(second.generation).not.toBe(first.generation)
    expect(second.held).toEqual([])
    await check()
    await session.resetHome()
    expect(session.state.phase).toBe(Phase.Ready)
    await check()
  } finally {
    await session.close()
  }
})

test('a conflicting /usr/bin is never replaced during initial selection', async () => {
  const { session, disk } = fixture()
  await rooted(await disk, async (root) => {
    await root.mkdir('usr', { mode: Mode.Executable })
    await root.symlink('/home/user', 'usr/bin')
  })
  await session.open()
  expect(session.state.phase).toBe(Phase.Failed)
  expect(session.state.message).toContain('/usr/bin')
  await rooted(await disk, async (root) => {
    expect(decode(await root.readlink('usr/bin'))).toBe('/home/user')
    expect(await stat(root, CURRENT)).toBeUndefined()
  })
  await session.close()
})

test('image payloads cannot own /usr or the kernel’s zone directory', () => {
  for (const path of ['/usr', '/usr/share', '/usr/share/zoneinfo', '/usr/share/zoneinfo/UTC']) {
    expect(validImageMountPath(path)).toBe(false)
  }
  expect(validImageMountPath('/usr/share/time')).toBe(true)
})

const PAGER = 'pager'
const HELPERS = [
  ['helper', '/usr/libexec/helper'],
  ['daemon', '/usr/sbin/daemon'],
] as const

/** A pager alone, and the same one with a program in each optional folder. */
function pagerImage(id: string, helpers: readonly (readonly [string, string])[]): Image {
  const programs = [makeUnit(PAGER, PAGER, '/usr/bin/pager', [])].concat(
    helpers.map(([name, path]) => makeUnit(name, PAGER, path, [])),
  )
  return {
    id: id.repeat(64),
    release: RELEASE_TAG,
    host: HOST_INTERFACE,
    units: programs.map(({ unit }) => unit),
    urls: Object.fromEntries(programs.map(({ unit, url }) => [unit.name, url])),
    payloads: {},
  }
}

async function expectHelpers({ disk, session }: ReturnType<typeof fixture>) {
  const fs = await disk
  for (const [name] of HELPERS) await session.installProgram(name)
  // A program reaches its helper through the links, which the session's own handle refuses.
  const shell = await fs.root('/')
  try {
    for (const [name, path] of HELPERS) {
      expect(decode((await shell.readFile(path)).bytes)).toBe(name + '-binary-bytes')
    }
  } finally {
    await shell.close()
  }
  await rooted(fs, async (root) => {
    for (const path of OPTIONAL_TREES) {
      expect(decode(await root.readlink(path))).toBe('/' + CURRENT + '/' + path)
    }
  })
}

async function expectNoOptionalLinks({ disk }: ReturnType<typeof fixture>) {
  await rooted(await disk, async (root) => {
    for (const path of OPTIONAL_TREES) expect(await stat(root, path)).toBeUndefined()
  })
}

test('a new home reaches programs in every folder of its image, also after a reopen and a reset', async () => {
  const app = fixture(pagerImage('a', HELPERS))
  try {
    await app.session.open()
    await expectHelpers(app)
    const { generation } = await app.session.status()
    await app.session.close()
    await app.session.open()
    await expectHelpers(app)
    expect((await app.session.status()).generation).toBe(generation)
    await app.session.resetHome()
    expect(app.session.state.phase).toBe(Phase.Ready)
    await expectHelpers(app)
  } finally {
    await app.session.close()
  }
})

test('an upgrade adds the folders that the new image needs and removes them with the last program', async () => {
  const app = fixture(pagerImage('a', []))
  const { session, platform } = app
  try {
    await session.open()
    await expectNoOptionalLinks(app)
    await session.close()

    platform.image = pagerImage('b', HELPERS)
    await session.open()
    await expectHelpers(app)
    await session.close()
    await session.open()
    await expectHelpers(app)
    await session.close()

    platform.image = pagerImage('c', [])
    await session.open()
    expect(session.state.phase).toBe(Phase.Ready)
    await expectNoOptionalLinks(app)
  } finally {
    await session.close()
  }
})

test('an upgrade leaves a folder that the user made and keeps the old image', async () => {
  const { disk, session, platform } = fixture(pagerImage('a', []))
  try {
    await session.open()
    const { generation } = await session.status()
    await session.close()
    await rooted(await disk, async (root) => {
      await root.mkdir('usr/libexec', { mode: Mode.Executable })
      await write(root, 'usr/libexec/mine', encode('mine'), Mode.Data, signal)
    })

    platform.image = pagerImage('b', HELPERS)
    await session.open()
    expect(session.state.phase).toBe(Phase.Failed)
    expect(session.state.message).toContain('/usr/libexec')
    await rooted(await disk, async (root) => {
      expect(decode((await root.readFile('usr/libexec/mine')).bytes)).toBe('mine')
      expect(decode(await root.readlink(CURRENT))).toBe('images/' + generation)
      expect(await stat(root, 'usr/sbin')).toBeUndefined()
    })
  } finally {
    await session.close()
  }
})

test('programs install into the folders that a release allows', () => {
  const accepts = (path: string) =>
    validImagePaths([makeUnit(PAGER, PAGER, path, []).unit.file], [])
  for (const folder of ['/bin', '/sbin', '/usr/bin', '/usr/sbin', '/usr/libexec']) {
    expect(accepts(folder + '/pager')).toBe(true)
    expect(accepts(folder)).toBe(false)
  }
  for (const path of ['/usr/lib/pager', '/usr/libexecs/pager', '/libexec/pager', '/opt/pager']) {
    expect(accepts(path)).toBe(false)
  }
})
