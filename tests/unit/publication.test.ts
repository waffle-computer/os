import { expect, test } from 'bun:test'
import { Errno, VfsErrnoError } from '@waffle-os/runtime'
import { manifest } from '../../scripts/manifest'
import { fetchVerifiedBytes } from '../../scripts/release-pin'
import { CURRENT, imagePath } from '../../src/session/catalog'
import { decode, rooted, stat } from '../../src/session/disk'
import { readManifest } from '../../src/session/inventory'
import { selection } from '../../src/session/ownership'
import { HaltReason, Phase } from '../../src/session/state'
import { fixture } from './fixture'
import { intercept, nextSettlement } from './fixtures/publication'

const catalog = await manifest()
const RELEASE_UNITS = ['echo', 'clear', 'cat'] as const
type ReleaseUnit = (typeof RELEASE_UNITS)[number]
// Download the release bytes once at load, outside every test's timeout.
const dataUrls = new Map(
  await Promise.all(
    catalog.units
      .filter((unit) => (RELEASE_UNITS as readonly string[]).includes(unit.name))
      .map(async (unit) => {
        const url = catalog.urls[unit.name]!
        const bytes = await fetchVerifiedBytes(url, unit.file.sha256, unit.file.bytes)
        return [
          unit.name,
          'data:application/wasm;base64,' + Buffer.from(bytes).toString('base64'),
        ] as const
      }),
  ),
)

function dataUrl(name: string) {
  const url = dataUrls.get(name)
  if (!url) throw new Error(`${name} is not in RELEASE_UNITS`)
  return url
}

function release(revision: string, names: readonly ReleaseUnit[]) {
  const units = catalog.units.filter((unit) => (names as readonly string[]).includes(unit.name))
  const urls = Object.fromEntries(units.map((unit) => [unit.name, dataUrl(unit.name)]))
  return { ...catalog, id: revision.repeat(64), units, urls }
}

async function original() {
  const app = fixture(release('a', ['echo', 'clear']))
  await app.session.open()
  // Echo and clear can arrive in separate batches. Wait for the one that installed both.
  const settled = nextSettlement(app.fs, () =>
    app.session.listPrograms().every((unit) => unit.state.kind === 'installed'),
  )
  await app.session.installProgram('base')
  await settled
  const { generation } = await app.session.status()
  await app.session.close()
  app.platform.image = release('b', ['clear', 'cat'])
  return { ...app, generation }
}

test('upgrade checks hardlinks and holds modified originals across boot, decline and confirmation', async () => {
  const { session, disk, generation, platform } = await original()
  const path = imagePath(generation)
  const ino = await rooted(await disk, async (root) => {
    const file = await root.open(path + '/usr/bin/echo', { access: 'write', truncate: true })
    await file.write(new TextEncoder().encode('edited'))
    await file.close()
    await root.symlink('/home/user', path + '/bin/extra')
    await root.sync()
    return (await root.stat(path + '/bin/clear')).ino
  })
  platform.image.urls.clear = 'data:,must-not-fetch'
  await session.open()
  expect(session.state.phase).toBe(Phase.Ready)
  const next = await session.status()
  expect(next.held).toEqual([generation])
  expect(next.generation).not.toBe(generation)
  await rooted(await disk, async (root) => {
    const fresh = imagePath(next.generation)
    expect((await root.stat(fresh + '/bin/clear')).ino).toBe(ino)
    expect(await stat(root, fresh + '/bin/echo')).toBeUndefined()
    expect((await root.stat(fresh + '/usr/bin/cat')).mode).toBe(0o755)
  })
  await session.close()
  await session.open()
  const declined = await session.cleanImages(async (paths) => {
    expect(paths).toContain('/' + path + '/usr/bin/echo')
    expect(paths).toContain('/' + path + '/bin/extra')
    return false
  })
  expect(declined).toBe(false)
  expect((await session.status()).held).toEqual([generation])
  await rooted(await disk, async (root) => {
    expect(decode((await root.readFile(path + '/usr/bin/echo')).bytes)).toBe('edited')
    await root.link(path + '/usr/bin/echo', 'home/user/saved')
  })
  const accepted = await session.cleanImages(async () => true)
  expect(accepted).toBe(true)
  expect((await session.status()).held).toEqual([])
  await rooted(await disk, async (root) => {
    expect(await stat(root, path)).toBeUndefined()
    expect(decode((await root.readFile('home/user/saved')).bytes)).toBe('edited')
  })
  await session.close()
})

test('a dropped durable reply reconciles to the complete new generation', async () => {
  const { session, fs, generation, disk } = await original()
  let switches = 0
  intercept(fs, (root) => {
    const replace = root.replaceSymlink.bind(root)
    root.replaceSymlink = async (...args) => {
      await replace(...args)
      switches++
      throw new Error('lost acknowledgement')
    }
  })
  await session.open()
  expect(session.state.phase).toBe(Phase.Ready)
  const next = await session.status()
  expect(next.generation).not.toBe(generation)
  await session.close()
  await session.open()
  expect((await session.status()).generation).toBe(next.generation)
  expect(switches).toBe(1)
  await rooted(await disk, async (root) => {
    expect(await stat(root, imagePath(generation))).toBeUndefined()
    expect((await readManifest(root, next.generation)).installed).toEqual(['cat', 'clear'])
  })
  await session.close()
})

test('quota failure removes the draft, then requires durable cleanup before another allocation', async () => {
  const { session, fs, generation, disk } = await original()
  const trace: string[] = []
  let full = true
  let reclaimed = false
  let refuse = true
  intercept(fs, (root) => {
    const { open, rmdir, mkdir, sync } = root
    root.mkdir = async (path, options) => {
      if (String(path).match(/draft-[^/]+$/)) trace.push('allocate')
      return mkdir.call(root, path, options)
    }
    root.open = async (path, options) => {
      const file = await open.call(root, path, options)
      if (full)
        file.write = async () => {
          throw new VfsErrnoError(Errno.ENOSPC)
        }
      return file
    }
    root.rmdir = async (path) => {
      await rmdir.call(root, path)
      if (!String(path).match(/draft-[^/]+$/)) return
      trace.push('unlink')
      reclaimed = true
    }
    root.sync = async () => {
      if (reclaimed && refuse) throw new Error('cannot sync cleanup')
      const result = await sync.call(root)
      if (reclaimed) trace.push(result.kind)
      return result
    }
  })
  await session.open()
  expect(session.state.phase).toBe(Phase.Failed)
  expect(trace).toEqual(['allocate', 'unlink'])
  full = false
  await session.open()
  expect(session.state.phase).toBe(Phase.Failed)
  expect(trace).toEqual(['allocate', 'unlink'])
  expect(await rooted(await disk, async (root) => (await selection(root)).id)).toBe(generation)
  refuse = false
  await session.open()
  expect(session.state.phase).toBe(Phase.Ready)
  expect(trace.slice(2).indexOf('allocate')).toBeGreaterThan(0)
  expect(trace[2]).toBe('durable')
  await session.close()
})

test('a closed tab leaves a renamed draft for recovery before publication', async () => {
  const { session, fs, generation, disk } = await original()
  let interrupted = false
  intercept(fs, (root) => {
    const rename = root.rename.bind(root)
    root.rename = async (...args) => {
      await rename(...args)
      if (interrupted) return
      interrupted = true
      void session.close()
    }
  })
  await session.open()
  await session.close()
  await rooted(await disk, async (root) => {
    expect((await selection(root)).id).toBe(generation)
    expect(await stat(root, '.waffle/pending')).toBeDefined()
  })
  await session.open()
  expect(session.state.phase).toBe(Phase.Ready)
  await rooted(await disk, async (root) => {
    expect(await stat(root, '.waffle/pending')).toBeUndefined()
    expect(decode(await root.readlink(CURRENT))).not.toContain(generation)
  })
  await session.close()
})

test('fixed links and the selected manifest must still match before home deletion', async () => {
  const { session, events, disk } = await original()
  await session.open()
  await rooted(await disk, async (root) => {
    await root.unlink('bin')
    await root.symlink('/home/user', 'bin')
  })
  await session.resetHome()
  expect(session.state.resetFailed).toBe(true)
  expect(events).not.toContain('unlink home/user true')
  await session.close()
  await session.open()
  expect(session.state.phase).toBe(Phase.Failed)
  expect(session.state.message).toContain('/bin')
})

test('an uncertain first install closes admission and reopens the selected image', async () => {
  const { session, fs } = fixture(release('d', ['echo']))
  const closed = Promise.withResolvers<void>()
  session.onChange = (state) => {
    if (state.phase === Phase.Closed && !state.closing) closed.resolve()
  }
  let broken = false
  intercept(fs, (root) => {
    const replace = root.replaceSymlink.bind(root)
    root.replaceSymlink = async (...params) => {
      const receipt = await replace(...params)
      if (params[2].exclusive) return receipt
      broken = true
      throw new Error('reply lost')
    }
    if (broken)
      root.reconcile = async () => {
        throw new Error('unavailable')
      }
  })
  await session.open()
  await closed.promise
  expect(session.state.haltReason).toBe(HaltReason.PowerOff)
  expect(session.state.message).toContain('Reopen')
  broken = false
  await session.open()
  expect((await session.status()).installed).toBe(1)
  await session.close()
})
