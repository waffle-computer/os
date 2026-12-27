import { expect, test } from 'bun:test'
import { CURRENT, Mode, TREES, validImageMountPath, ZONES } from '../../src/session/catalog'
import { decode, encode, Kind, rooted, stat, write } from '../../src/session/disk'
import { Phase } from '../../src/session/state'
import { fixture } from './fixture'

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
