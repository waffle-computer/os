import { expect, test } from 'bun:test'
import { Errno, VfsErrnoError, type RootedFilesystem } from '@waffle-os/runtime'
import { manifest } from '../../scripts/manifest'
import { fetchVerifiedBytes } from '../../scripts/release-pin'
import { CURRENT, imagePath, PYTHON, PYTHON_STDLIB_KEY } from '../../src/session/catalog'
import { decode, encode, rooted, stat } from '../../src/session/disk'
import { readManifest } from '../../src/session/inventory'
import { selection } from '../../src/session/ownership'
import { LINE_EDITOR_READS } from '../../src/session/shell-startup'
import { HaltReason, Phase } from '../../src/session/state'
import { fixture } from './fixture'
import { setPayloadUrl } from './fixtures/pending'
import { intercept } from './fixtures/publication'
import { buildTar, PYTHON_PATH, VALID_ENTRIES } from './fixtures/python-archive'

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
  // Both programs fill in place. Neither fill publishes a new generation.
  await app.session.installProgram('base')
  const { generation, installed } = await app.session.status()
  expect(installed).toBe(2)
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

function pythonImage(entries = VALID_ENTRIES) {
  const { descriptor } = buildTar(entries)
  const python = catalog.units.find((unit) => unit.name === PYTHON)!
  const echo = catalog.units.find((unit) => unit.name === 'echo')!
  const file = { ...echo.file, path: python.file.path }
  return {
    ...catalog,
    units: [{ ...python, file }],
    urls: { python: dataUrl('echo') },
    payloads: { [PYTHON_STDLIB_KEY]: descriptor },
  }
}

test('an uncertain library install closes admission and reopens the selected image', async () => {
  const { session, fs, platform, boots } = fixture(pythonImage())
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
  boots[0]!.consoleHandle.pushOutput(encode(`${LINE_EDITOR_READS}~ $ `))
  await session.console.ready
  await closed.promise
  expect(session.state.haltReason).toBe(HaltReason.PowerOff)
  expect(session.state.message).toContain('Reopen')
  broken = false
  setPayloadUrl(platform.image, PYTHON_STDLIB_KEY, 'data:,must-not-fetch')
  await session.open()
  await session.installProgram(PYTHON)
  expect((await session.status()).installed).toBe(1)
  await session.close()
})

test('the first start on a partial same-image disk adds missing names and keeps completed files', async () => {
  const { session, disk, platform } = fixture(release('a', ['echo']))
  await session.open()
  await session.installProgram('echo')
  const first = await session.status()
  await session.close()
  const original = await rooted(await disk, async (root) => {
    await root.symlink('/usr/bin/echo', 'home/user/my-echo')
    return root.stat(imagePath(first.generation) + '/bin/echo')
  })
  platform.image = release('a', ['echo', 'cat'])
  platform.image.urls.echo = 'data:,must-not-fetch'
  platform.image.urls.cat = 'data:,wrong'
  await session.open()
  await expect(session.installProgram('cat')).rejects.toThrow('length mismatch')
  const partial = await session.status()
  expect(partial.generation).not.toBe(first.generation)
  expect(partial).toMatchObject({ installed: 1, failed: 1, held: [] })
  const pending = await rooted(await disk, async (root) => {
    const base = imagePath(partial.generation)
    expect((await readManifest(root, partial.generation)).installed).toEqual(['cat', 'echo'])
    expect(await root.stat(base + '/bin/echo')).toMatchObject({
      ino: original.ino,
      mtimeNs: original.mtimeNs,
    })
    expect(decode(await root.readlink('home/user/my-echo'))).toBe('/usr/bin/echo')
    return root.stat(base + '/bin/cat')
  })
  expect(pending.pending).toBe(true)
  await session.close()
  platform.image.urls.cat = dataUrl('cat')
  await session.open()
  await session.installProgram('cat')
  expect(await session.status()).toMatchObject({
    generation: partial.generation,
    installed: 2,
    failed: 0,
  })
  await session.close()
})

test('an upgrade reuses a pending inode without reading it and replaces changed content', async () => {
  const image = release('a', ['echo', 'cat'])
  image.urls.cat = 'data:,unavailable'
  image.urls.echo = 'data:,unavailable'
  const { session, disk, platform } = fixture(image)
  await session.open()
  await expect(session.installProgram('base')).rejects.toThrow('length mismatch')
  const first = await session.status()
  await session.close()
  const base = imagePath(first.generation)
  const before = await rooted(await disk, async (root) => ({
    cat: await root.stat(base + '/bin/cat'),
    echo: await root.stat(base + '/bin/echo'),
  }))
  const next = release('b', ['echo', 'cat'])
  const clear = release('b', ['clear']).units[0]!
  next.units = next.units.map((unit) =>
    unit.name === 'echo' ? { ...unit, file: { ...clear.file, path: unit.file.path } } : unit,
  )
  next.urls.echo = dataUrl('clear')
  platform.image = next
  await session.open()
  await session.installProgram('base')
  const updated = await session.status()
  expect(updated.held).toEqual([])
  const fresh = imagePath(updated.generation)
  await rooted(await disk, async (root) => {
    const cat = await root.stat(fresh + '/bin/cat')
    expect(cat.ino).toBe(before.cat.ino)
    expect(cat.version.file).toBe(before.cat.version.file)
    expect(cat.mtimeNs).toBe(before.cat.mtimeNs)
    const echo = await root.stat(fresh + '/bin/echo')
    expect(echo.version.file).not.toBe(before.echo.version.file)
    expect(echo.size).toBe(BigInt(clear.file.bytes))
  })
  await session.close()
})

test('a full disk after library publication leaves Python pending and reuses the archive on reopen', async () => {
  const { session, fs, disk, lazyCalls, platform } = fixture(pythonImage())
  let full = true
  intercept(fs, (root) => {
    const fill = root.fillPending.bind(root)
    root.fillPending = async (...args) => {
      if (full) throw new VfsErrnoError(Errno.ENOSPC, 'no space for executable')
      await fill(...args)
    }
  })
  await session.open()
  const registration = lazyCalls[0]!
  const library = ['/usr/local/lib/python3.15/', '/.waffle/current/usr/local/lib/python3.15/']
  expect(registration.spec.prefixes).toEqual(expect.arrayContaining(library))
  const failure = await session.installProgram(PYTHON).catch((error: unknown) => error)
  expect(failure).toMatchObject({ errno: Errno.ENOSPC })
  expect(registration.marked).toEqual([{ prefixes: library }])
  const before = await session.status()
  expect(before).toMatchObject({ installed: 0, failed: 1 })
  const path = imagePath(before.generation) + PYTHON_PATH
  const pending = await rooted(await disk, async (root) => {
    expect((await readManifest(root, before.generation)).payloads[PYTHON_STDLIB_KEY]).toBe(
      platform.image.payloads[PYTHON_STDLIB_KEY]!.sha256,
    )
    expect(
      decode(
        (await root.readFile(imagePath(before.generation) + '/usr/local/lib/python3.15/os.py'))
          .bytes,
      ),
    ).toContain('posix')
    return root.stat(path)
  })
  expect(pending.pending).toBe(true)
  await session.close()
  full = false
  setPayloadUrl(platform.image, PYTHON_STDLIB_KEY, 'data:,must-not-fetch')
  await session.open()
  expect(lazyCalls[1]!.spec.prefixes).toEqual(['/run/waffle-demos/'])
  await session.installProgram('/bin/python3')
  expect(await session.status()).toMatchObject({ generation: before.generation, installed: 1 })
  await rooted(await disk, async (root) => {
    const ready = await root.stat(path)
    expect(ready.pending).toBeUndefined()
    expect(ready.ino).toBe(pending.ino)
    expect(ready.version).toEqual(pending.version)
  })
  await session.close()
})

test('both library prefixes wait for the new archive while the unchanged Python stays pending', async () => {
  const { session, platform, disk, lazyCalls } = fixture(pythonImage())
  await session.open()
  await session.installProgram(PYTHON)
  await session.close()
  const upgrade = pythonImage(
    VALID_ENTRIES.concat([['usr/local/lib/python3.15/new.py', 'value = 42']]),
  )
  upgrade.id = '8'.repeat(64)
  const archiveUrl = upgrade.payloads[PYTHON_STDLIB_KEY]!.url
  setPayloadUrl(upgrade, PYTHON_STDLIB_KEY, 'data:,broken')
  upgrade.urls.python = 'data:,must-not-fetch'
  platform.image = upgrade
  await session.open()
  const rejected = await session.installProgram(PYTHON).catch((error: unknown) => error)
  expect(rejected).toBeInstanceOf(Error)
  const before = await session.status()
  const original = await rooted(await disk, async (root) => {
    expect(
      (await readManifest(root, before.generation)).payloads[PYTHON_STDLIB_KEY],
    ).toBeUndefined()
    return root.stat(imagePath(before.generation) + PYTHON_PATH)
  })
  expect(original.pending).toBe(true)
  const registration = lazyCalls[1]!
  expect(registration.marked).toEqual([])
  setPayloadUrl(upgrade, PYTHON_STDLIB_KEY, archiveUrl)
  const signal = new AbortController().signal
  await Promise.all([
    registration.materialize('/usr/local/lib/python3.15/new.py', signal),
    registration.materialize('/.waffle/current/usr/local/lib/python3.15/new.py', signal),
  ])
  const after = await session.status()
  expect(after.installed).toBe(1)
  expect(after.generation).not.toBe(before.generation)
  await rooted(await disk, async (root) => {
    const base = imagePath(after.generation)
    const entry = await root.stat(base + PYTHON_PATH)
    expect(entry.ino).toBe(original.ino)
    expect(entry.pending).toBeUndefined()
    expect(decode((await root.readFile(base + '/usr/local/lib/python3.15/new.py')).bytes)).toBe(
      'value = 42',
    )
  })
  await session.close()
})

test('stopping with a finished stage aborts it before the fill and a new boot can retry', async () => {
  const { session, fs, disk, boots } = fixture(release('a', ['cat']))
  const finished = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<void>()
  let aborted = false
  session.onStopping = async () => stopped.resolve()
  intercept(fs, (root) => {
    const stageFile = root.stageFile.bind(root)
    root.stageFile = async (options) => {
      const stage = await stageFile(options)
      return holdStage(stage)
    }
  })
  function holdStage(stage: Awaited<ReturnType<RootedFilesystem['stageFile']>>) {
    const finish = stage.finish.bind(stage)
    const abort = stage.abort.bind(stage)
    stage.finish = async () => {
      await finish()
      finished.resolve()
      await stopped.promise
    }
    stage.abort = async () => {
      await abort()
      aborted = true
    }
    return stage
  }
  await session.open()
  boots[0]!.consoleHandle.pushOutput(encode(`${LINE_EDITOR_READS}~ $ `))
  await session.console.ready
  await finished.promise
  const before = await session.status()
  await session.close()
  expect(aborted).toBe(true)
  const path = imagePath(before.generation) + '/usr/bin/cat'
  const pending = await rooted(await disk, (root) => root.stat(path))
  expect(pending.pending).toBe(true)
  await session.open()
  await session.installProgram('cat')
  const entry = await rooted(await disk, (root) => root.stat(path))
  expect(entry.ino).toBe(pending.ino)
  expect(entry.pending).toBeUndefined()
  await session.close()
})
