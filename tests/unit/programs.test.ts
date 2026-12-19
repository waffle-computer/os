import { afterEach, expect, spyOn, test } from 'bun:test'
import { BootFamily, imagePath, Link, Mode, type Image, type Unit } from '../../src/session/catalog'
import { decode, digest, encode, Kind, rooted, stat, sync, write } from '../../src/session/disk'
import { DEMO_BIN_DIR } from '../../src/session/etc'
import { management, selection } from '../../src/session/ownership'
import { Phase } from '../../src/session/state'
import { fixture } from './fixture'
import { intercept, nextSettlement } from './fixtures/publication'

async function syntheticUnit(
  name: string,
  family: string,
  path: string,
  aliases: readonly string[],
  seed: number,
): Promise<{ unit: Unit; bytes: Uint8Array }> {
  const bytes = Uint8Array.of(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, seed)
  const sha256 = await digest(bytes)
  const unit: Unit = {
    name,
    family,
    base: family === 'grep',
    file: { path, mode: Mode.Executable, bytes: bytes.length, sha256 },
    links: aliases.map((alias) => ({ path: alias, target: path, kind: Link.Hard })),
    receipt: {
      version: 1,
      profile: 'ordinary',
      fork: 'continuation',
      revision: 5,
      interruptRevision: 43,
      outputSha256: sha256,
    } as unknown as Unit['receipt'],
  }
  return { unit, bytes }
}

async function bootUnitsFixture() {
  const init = await syntheticUnit(
    BootFamily.Init,
    BootFamily.Init,
    '/sbin/init',
    ['/sbin/reboot', '/sbin/poweroff', '/sbin/halt', '/usr/bin/sync'],
    1,
  )
  const hostctl = await syntheticUnit(
    BootFamily.Hostctl,
    BootFamily.Hostctl,
    '/usr/bin/hostctl',
    ['/usr/bin/pkg', '/usr/bin/status', '/usr/bin/save', '/usr/bin/reset'],
    2,
  )
  const dash = await syntheticUnit(
    BootFamily.Dash,
    BootFamily.Dash,
    '/usr/bin/dash',
    ['/bin/dash', '/bin/sh'],
    3,
  )
  const bash = await syntheticUnit(
    BootFamily.Bash,
    BootFamily.Bash,
    '/usr/bin/bash',
    ['/bin/bash'],
    4,
  )
  const grep = await syntheticUnit('grep', 'grep', '/usr/bin/grep', ['/bin/grep'], 5)
  const payloads = new Map<string, Uint8Array>([
    ['https://unit.test/init.wasm', init.bytes],
    ['https://unit.test/hostctl.wasm', hostctl.bytes],
    ['https://unit.test/dash.wasm', dash.bytes],
    ['https://unit.test/bash.wasm', bash.bytes],
    ['https://unit.test/grep.wasm', grep.bytes],
  ])
  const image: Image = {
    id: 'b'.repeat(64),
    release: 'test-pid1',
    host: 8,
    units: [init.unit, hostctl.unit, dash.unit, bash.unit, grep.unit],
    urls: {
      init: 'https://unit.test/init.wasm',
      hostctl: 'https://unit.test/hostctl.wasm',
      dash: 'https://unit.test/dash.wasm',
      bash: 'https://unit.test/bash.wasm',
      grep: 'https://unit.test/grep.wasm',
    },
    archiveUrl: 'https://unit.test/python-stdlib.tgz',
    archive: {
      argv0: '/cross-build/wasm32-wasip1/python.wasm',
      sha256: '0'.repeat(64),
      compressedBytes: 0,
      tarBytes: 0,
      payloadFiles: 0,
      payloadBytes: 0,
    },
  }
  const app = fixture(image)
  return { ...app, payloads }
}

const activeFetchSpies = new Set<ReturnType<typeof spyOn>>()
afterEach(() => {
  for (const spy of activeFetchSpies) spy.mockRestore()
  activeFetchSpies.clear()
})

function requestUrl(input: Parameters<typeof fetch>[0]) {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

function mockFetch(handler: (url: string, signal?: AbortSignal | null) => Promise<Response>) {
  const fn = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      handler(requestUrl(input), init?.signal),
    { preconnect: globalThis.fetch.preconnect },
  )
  const spy = spyOn(globalThis, 'fetch').mockImplementation(fn)
  activeFetchSpies.add(spy)
  return spy
}

function servePayload(payloads: ReadonlyMap<string, Uint8Array>, url: string) {
  const bytes = payloads.get(url)
  if (!bytes) return new Response(null, { status: 404 })
  return new Response(new Uint8Array(bytes), { status: 200 })
}

test('cold boot pre-stages boot-critical units before PID 1 and lazily materializes remaining units', async () => {
  const { session, payloads, boots, lazyCalls, disk } = await bootUnitsFixture()
  const holdGrep = Promise.withResolvers<void>()
  const grepRequested = Promise.withResolvers<void>()
  mockFetch(async (url, signal) => {
    if (url.endsWith('/grep.wasm')) {
      grepRequested.resolve()
      await new Promise<void>((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        void holdGrep.promise.then(resolve)
      })
    }
    return servePayload(payloads, url)
  })

  try {
    await session.open()
    expect(session.state.phase).toBe(Phase.Ready)
    expect(boots).toHaveLength(1)
    expect(boots[0]!.executable).toBe('/sbin/init')

    // All 4 boot-critical units installed before PID 1 started; grep stays pending in lazyPaths.
    const status = await session.status()
    expect(status.installed).toBe(4)
    expect(status.pending).toBe(1)

    expect(lazyCalls).toHaveLength(1)
    const reg = lazyCalls[0]!
    expect(reg.spec.paths).toContain('/usr/bin/grep')
    expect(reg.spec.paths).toContain('/.waffle/current/usr/bin/grep')
    expect(reg.spec.paths).toContain('/bin/grep')
    expect(reg.spec.paths).toContain('/.waffle/current/bin/grep')
    expect(reg.spec.prefixes).toContain(`${DEMO_BIN_DIR}/`)

    await grepRequested.promise
    const cancel = new AbortController()
    const abortedWait = reg.materialize('/usr/bin/grep', cancel.signal)
    cancel.abort(new Error('ctrl-c'))
    await expect(abortedWait).rejects.toThrow('ctrl-c')

    const liveWait = reg.materialize('/.waffle/current/bin/grep', new AbortController().signal)
    holdGrep.resolve()
    await liveWait

    expect((await session.status()).installed).toBe(5)
    expect(reg.marked.some((entry) => entry.paths?.includes('/usr/bin/grep'))).toBe(true)
    const demoDir = await rooted(await disk, (root) => stat(root, DEMO_BIN_DIR.slice(1)))
    expect(demoDir?.kind).toBe(Kind.Directory)
  } finally {
    holdGrep.resolve()
    await session.close()
  }
})

test('unknown program install rejects cleanly', async () => {
  const { session } = fixture()
  await session.open()
  await expect(session.installProgram('nonexistent')).rejects.toThrow('Unknown')
  await session.close()
})

async function beforeBatch() {
  const app = await bootUnitsFixture()
  const { session, payloads, platform } = app
  const grep = platform.image.urls.grep!
  const bytes = payloads.get(grep)!
  payloads.delete(grep)
  mockFetch(async (url) => servePayload(payloads, url))
  await session.open()
  await expect(session.installProgram('grep')).rejects.toThrow('404')
  const { generation } = await session.status()
  payloads.set(grep, bytes)
  return { ...app, generation }
}

const Switch = {
  Normal: 'normal settlement',
  Lost: 'a lost reply',
  Close: 'a failed handle close',
} as const
test.each(Object.values(Switch))(
  'a batch preserves a synced replacement through %s',
  async (outcome) => {
    const { fs, disk, session, generation, payloads } = await beforeBatch()
    const program = '/usr/bin/bash'
    const path = imagePath(generation) + program
    const settled = nextSettlement(fs)
    const closed = Promise.withResolvers<void>()
    session.onChange = (state) => {
      if (state.phase === Phase.Closed && !state.closing) closed.resolve()
    }
    let interrupted = false
    intercept(fs, (root) => {
      const replace = root.replaceSymlink.bind(root)
      const close = root.close.bind(root)
      root.replaceSymlink = async (...args) => {
        const saved = 'home/user/saved'
        await write(root, saved, encode('late'), Mode.Data, new AbortController().signal)
        await root.rename(saved, path)
        await sync(root)
        const result = await replace(...args)
        interrupted = outcome !== Switch.Normal
        if (outcome === Switch.Lost) throw new Error('reply lost')
        return result
      }
      root.close = async () => {
        await close()
        if (interrupted && outcome === Switch.Close) throw new Error('close failed')
      }
      if (interrupted) root.reconcile = async () => Promise.reject(new Error('unavailable'))
    })
    const install = session.installProgram('grep')
    if (outcome === Switch.Normal) {
      await install
      await settled
      await session.close()
    } else {
      await install.catch(() => undefined)
      await closed.promise
      expect(session.state.message).toContain('Reopen')
    }
    interrupted = false
    await session.open()
    const after = await session.status()
    expect(after).toMatchObject({ held: [generation], installed: 5 })
    const declined = await session.cleanImages(async (paths) => {
      expect(paths).toContain('/' + path)
      return false
    })
    expect(declined).toBe(false)
    await rooted(await disk, async (root) => {
      expect(decode((await root.readFile(path)).bytes)).toBe('late')
      const current = await root.readFile(imagePath(after.generation) + program)
      expect(current.bytes).toEqual(payloads.get('https://unit.test/bash.wasm')!)
    })
    await session.close()
  },
)

test('a refused batch rolls back its hold and a clean retry reclaims the prior image', async () => {
  const { session, fs, disk, generation } = await beforeBatch()
  const open = fs.root
  intercept(fs, (root) => {
    root.replaceSymlink = async () => {
      throw new Error('switch refused')
    }
  })
  const failure = await session.installProgram('grep').catch((error: unknown) => error)
  expect(failure).toEqual(new Error('switch refused'))
  fs.root = open
  await rooted(await disk, async (root) => {
    expect((await selection(root)).id).toBe(generation)
    expect(await management(root, generation)).toEqual([])
  })
  const settled = nextSettlement(fs)
  await session.installProgram('grep')
  await settled
  const after = await session.status()
  expect(after.generation).not.toBe(generation)
  await rooted(await disk, async (root) => {
    expect(await management(root, after.generation)).toEqual([])
    expect(await stat(root, imagePath(generation))).toBeUndefined()
  })
  await session.close()
})
