import { receipt } from './fixtures/receipt'
import { HOST_INTERFACE } from '../../scripts/release-pin'
import { afterEach, expect, spyOn, test } from 'bun:test'
import { BootOutcomeKind } from '@waffle-os/runtime'
import { BootFamily, imagePath, Mode, type Image, type Unit } from '../../src/session/catalog'
import { decode, digest, encode, names, rooted, stat, sync, write } from '../../src/session/disk'
import { readManifest } from '../../src/session/inventory'
import { management, selection } from '../../src/session/ownership'
import { Provisioner } from '../../src/session/provision'
import { LINE_EDITOR_READS, ShellReadiness } from '../../src/session/shell-startup'
import { Phase } from '../../src/session/state'
import { fixture, type MockLocalClient } from './fixture'
import { dualFamilyImage } from './fixtures/payloads'
import { intercept } from './fixtures/publication'
import { desktopBoot } from './fixtures/desktop-boot'
import { firstDisplay, localDisplay } from './fixtures/terminal-display'
import { geometry } from './fixtures/terminal-view'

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
    links: aliases.map((alias) => ({ path: alias, target: path })),
    payloads: [],
    receipt: receipt({ bytes: bytes.length, sha256 }, 'continuation'),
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
    host: HOST_INTERFACE,
    units: [init.unit, hostctl.unit, dash.unit, bash.unit, grep.unit],
    urls: {
      init: 'https://unit.test/init.wasm',
      hostctl: 'https://unit.test/hostctl.wasm',
      dash: 'https://unit.test/dash.wasm',
      bash: 'https://unit.test/bash.wasm',
      grep: 'https://unit.test/grep.wasm',
    },
    payloads: {},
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
  const { session, payloads, boots, lazyCalls, pendingCalls, disk } = await bootUnitsFixture()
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

    // All 4 boot-critical units installed before PID 1 started; grep already has an inode.
    const status = await session.status()
    expect(status.installed).toBe(4)
    expect(status.pending).toBe(1)

    expect(lazyCalls).toBeEmpty()
    const base = imagePath(status.generation)
    const info = await rooted(await disk, async (root) => {
      expect(await names(root, 'home/user')).toEqual([])
      expect(await stat(root, 'run/waffle-demos')).toBeUndefined()
      expect(await stat(root, 'var/cache/waffle-demos')).toBeUndefined()
      const record = await readManifest(root, status.generation)
      expect(record.installed).toEqual(['init', 'hostctl', 'dash', 'bash', 'grep'])
      const file = await root.stat(base + '/usr/bin/grep')
      expect(file.pending).toBe(true)
      expect(file.nlink).toBe(2n)
      expect((await root.stat(base + '/bin/grep')).ino).toBe(file.ino)
      return { ...file, sha256: record.files.at(-1)!.sha256 }
    })
    expect(pendingCalls).toHaveLength(1)
    const { handler } = pendingCalls[0]!
    boots[0]!.consoleHandle.pushOutput(encode(`${LINE_EDITOR_READS}~ $ `))
    await session.console.ready
    await grepRequested.promise
    const cancel = new AbortController()
    await expect(handler({ ...info, ino: info.ino + 1n }, cancel.signal)).rejects.toThrow('Unknown')
    const abortedWait = handler(info, cancel.signal)
    cancel.abort(new Error('ctrl-c'))
    await expect(abortedWait).rejects.toThrow('ctrl-c')

    const liveWait = handler(info, new AbortController().signal)
    holdGrep.resolve()
    await liveWait
    expect(await session.status()).toMatchObject({ installed: 5, generation: status.generation })
    await rooted(await disk, async (root) => {
      const ready = await root.stat(base + '/usr/bin/grep')
      expect(ready.pending).toBeUndefined()
      expect(ready).toMatchObject({
        ino: info.ino,
        version: info.version,
        mtimeNs: info.mtimeNs,
        ctimeNs: info.ctimeNs,
      })
      expect((await root.readFile(base + '/bin/grep')).bytes).toEqual(
        payloads.get('https://unit.test/grep.wasm')!,
      )
    })
  } finally {
    holdGrep.resolve()
    await session.close()
    expect(pendingCalls[0]?.disposed).toBe(true)
    expect(lazyCalls).toBeEmpty()
  }
})

type BootFixture = Awaited<ReturnType<typeof bootUnitsFixture>>
const windowCallbacks = () => ({ output: localDisplay(), onExited() {} })

async function endFirstShell(
  { hostHubs, session, boots }: BootFixture,
  failed: boolean,
  display: ReturnType<typeof firstDisplay>['display'],
) {
  const peer = hostHubs[0]!.connect({ pid: 1, generation: 1 })
  peer.send('{"role":"init-lifecycle"}\n')
  await peer.readLine()
  const first = session.firstShell!
  const { slavePath: tty, generation } = boots[0]!.extraHandles[0]!
  if (failed) {
    peer.send(
      JSON.stringify({ event: 'tty-failed', tty, generation, error: 'spawn failed' }) + '\n',
    )
  } else {
    const opening = first.open(geometry, { output: display, onExited() {} })
    peer.send(JSON.stringify({ event: 'tty-started', tty, generation, pid: 7 }) + '\n')
    await (await opening)!.close()
    await peer.readLine() // close-tty
  }
  expect(await first.ready).toBe(ShellReadiness.Ended)
  return peer
}

async function openWindow({ session, boots }: BootFixture, peer: MockLocalClient, pid: number) {
  const port = await session.openExtraTerminal(geometry, windowCallbacks())
  await peer.readLine() // open-tty
  const { tty, generation, io } = port!
  peer.send(JSON.stringify({ event: 'tty-started', tty, generation, pid }) + '\n')
  const handle = boots[0]!.extraHandles.at(-1)!
  return async () => {
    handle.pushOutput(encode(`${LINE_EDITOR_READS}~ $ `))
    expect(await io.ready).toBe(ShellReadiness.Ready)
    expect((await session.checkpoint()).ok).toBe(true)
  }
}

test.each(['closes', 'fails to start'])(
  'the first usable prompt starts downloads once when Terminal 1 %s before prompting',
  async (end) => {
    const app = await bootUnitsFixture()
    const { session, boots, payloads } = app
    const fetches = mockFetch(async (url) => servePayload(payloads, url))
    const starts = spyOn(Provisioner.prototype, 'start')
    const { display } = firstDisplay(geometry)
    session.desktop = desktopBoot
    session.prepareFirstShell = async () => display
    try {
      await session.open()
      fetches.mockClear()
      boots[0]!.consoleHandle.pushOutput(encode(LINE_EDITOR_READS))
      const peer = await endFirstShell(app, end === 'fails to start', display)
      const secondPrompt = await openWindow(app, peer, 8)
      const thirdPrompt = await openWindow(app, peer, 9)
      expect(await session.status()).toMatchObject({ installed: 4, pending: 1 })
      expect(starts).not.toHaveBeenCalled()
      expect(fetches).not.toHaveBeenCalled()

      await secondPrompt()
      expect(starts).toHaveBeenCalledTimes(1)
      await thirdPrompt()
      expect(starts).toHaveBeenCalledTimes(1)
      while ((await session.status()).pending) await Bun.sleep(1)
      expect(await session.status()).toMatchObject({ installed: 5, failed: 0 })
      expect(fetches).toHaveBeenCalledTimes(1)
    } finally {
      starts.mockRestore()
      boots[0]?.resolveOutcome({ kind: BootOutcomeKind.STOPPED })
      await session.close()
    }
  },
)

test('unrelated paths and unknown programs never trigger a download or publish commands', async () => {
  const { session, lazyCalls, disk } = fixture(dualFamilyImage({ id: 'a' }).image)
  const fetch = mockFetch(async () => new Response(null, { status: 404 }))
  try {
    await session.open()
    const registration = lazyCalls[0]!
    const signal = new AbortController().signal
    for (const path of [
      '/usr/bin/missing',
      '/home/user/wink-gears',
      '/run/waffle-demos/wink-gears',
    ]) {
      await registration.materialize(path, signal)
    }
    await expect(session.installProgram('wink-gears')).rejects.toThrow('Unknown')
    expect(fetch).not.toHaveBeenCalled()
    expect(registration.marked).toBeEmpty()
    await rooted(await disk, async (root) => {
      expect(await stat(root, 'run/waffle-demos')).toBeUndefined()
      expect(await stat(root, 'var/cache/waffle-demos')).toBeUndefined()
    })
  } finally {
    await session.close()
  }
})

test('a failed boot download publishes nothing and a retry starts from a clean selection', async () => {
  const { session, payloads, disk, boots } = await bootUnitsFixture()
  const url = 'https://unit.test/dash.wasm'
  const original = payloads.get(url)!
  payloads.set(url, new Uint8Array(original.length))
  mockFetch(async (url) => servePayload(payloads, url))
  await session.open()
  expect(session.state.phase).toBe(Phase.Failed)
  expect(session.state.message).toContain('Digest mismatch')
  expect(boots).toHaveLength(0)
  await rooted(await disk, async (root) => {
    expect(await stat(root, '.waffle/current')).toBeUndefined()
    expect(await stat(root, '.waffle/pending')).toBeUndefined()
  })
  payloads.set(url, original)
  await session.open()
  await session.installProgram('grep')
  expect(boots).toHaveLength(1)
  await session.close()
})

test('a verified fill follows the inode through a rename and leaves a replacement alone', async () => {
  const { session, payloads, disk } = await bootUnitsFixture()
  const release = Promise.withResolvers<void>()
  mockFetch(async (url) => {
    if (url.endsWith('/grep.wasm')) await release.promise
    return servePayload(payloads, url)
  })
  try {
    await session.open()
    const base = imagePath((await session.status()).generation)
    const path = base + '/usr/bin/grep'
    const replacement = new TextEncoder().encode('new file')
    await rooted(await disk, async (root) => {
      await root.unlink(base + '/bin/grep')
      await root.rename(path, 'home/user/renamed')
      const file = await root.open(path, { access: 'write', create: true, exclusive: true })
      await file.write(replacement)
      await file.close()
    })
    release.resolve()
    await session.installProgram('grep')
    await rooted(await disk, async (root) => {
      expect((await root.readFile(path)).bytes).toEqual(replacement)
      expect((await root.readFile('home/user/renamed')).bytes).toEqual(
        payloads.get('https://unit.test/grep.wasm')!,
      )
    })
  } finally {
    release.resolve()
    await session.close()
  }
})

async function beforeGrep() {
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

test('a grep retry fills in place and leaves a saved bash replacement selected', async () => {
  const { session, disk, fs, generation, payloads } = await beforeGrep()
  const base = imagePath(generation)
  const path = base + '/usr/bin/bash'
  const saved = 'home/user/saved'
  intercept(fs, (root) => {
    const fill = root.fillPending.bind(root)
    root.fillPending = async (...args) => {
      await write(root, saved, encode('late'), Mode.Data, new AbortController().signal)
      await root.rename(saved, path)
      await sync(root)
      return fill(...args)
    }
    root.replaceSymlink = async () => {
      throw new Error('Ordinary fills must keep the current image')
    }
  })
  await session.installProgram('grep')
  expect(await session.status()).toMatchObject({ generation, installed: 5, held: [] })
  await rooted(await disk, async (root) => {
    expect((await selection(root)).id).toBe(generation)
    expect(await management(root, generation)).toEqual([])
    expect(decode((await root.readFile(path)).bytes)).toBe('late')
    expect((await root.readFile(base + '/bin/bash')).bytes).toEqual(
      payloads.get('https://unit.test/bash.wasm')!,
    )
  })
  await session.close()
})
