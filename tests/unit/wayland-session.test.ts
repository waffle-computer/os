import { expect, test } from 'bun:test'
import type { Runtime } from '@waffle-os/runtime'
import { rooted } from '../../src/session/disk'
import {
  openWaylandRuntime,
  WAYLAND_KEYMAP_NAME,
  WAYLAND_RUNTIME_DIR,
  WAYLAND_SOCKET_NAME,
} from '../../src/session/wayland'
import { fixture } from './fixture'

function createMockDisplaySurface(reboundCanvases: HTMLCanvasElement[]) {
  return {
    id: 1,
    presentShm: async () => {},
    rebindSink: async (canvas: HTMLCanvasElement) => {
      reboundCanvases.push(canvas)
      return { republished: true, retainedLost: false }
    },
    unmap: () => {},
    dispose: () => {},
  }
}

function createMockDisplay(reboundCanvases: HTMLCanvasElement[]) {
  return {
    createGraphicsSession() {
      return { revoke() {} }
    },
    createSurface() {
      return createMockDisplaySurface(reboundCanvases)
    },
    async stageRevision(group: number, revision: number) {
      return { group, revision, latchedRevision: revision, applied: true }
    },
  }
}

test('openWayland prepares /run/user/1000 (0700), binds wayland-0, keeps display lazy until openDisplay/graphics, and tears down on close', async () => {
  const { fs, runtime } = fixture()
  const calls: string[] = []
  let displayOpened = false
  let listenerClosed = false
  let leaseReleased = false
  const reboundCanvases: HTMLCanvasElement[] = []

  fs.stat = async (path) => {
    calls.push(`stat:${path}`)
    return path === '/run' ? { kind: 'dir' } : undefined
  }
  fs.chmod = async (path, mode) => {
    calls.push(`chmod:${path}:${mode.toString(8)}`)
  }
  let writeFileCalls = 0
  let createdMemfdBytes: Uint8Array | undefined
  fs.writeFile = async (path, data, opts?: { mode?: number }) => {
    writeFileCalls++
    calls.push(`writeFile:${path}:${(data as Uint8Array).byteLength}:${opts?.mode?.toString(8)}`)
  }
  fs.directoryHandle = async (path) => {
    calls.push(`dirHandle:${path}`)
    return {
      handle: 7,
      release() {
        leaseReleased = true
      },
    }
  }
  runtime.network = async () => ({
    async listenLocal(opts: { directory: number; name: string }) {
      calls.push(`listen:${opts.directory}:${opts.name}`)
      const channel = new MessageChannel()
      return {
        port: channel.port2,
        async createMemfd(bytes: Uint8Array, options?: { readonly name?: string }) {
          createdMemfdBytes = bytes
          calls.push(`createMemfd:${options?.name ?? ''}:${bytes.byteLength}`)
          return 'keymap-transfer-1'
        },
        async close() {
          listenerClosed = true
          channel.port1.close()
          channel.port2.close()
        },
      }
    },
  })
  runtime.display = async () => {
    displayOpened = true
    return createMockDisplay(reboundCanvases)
  }

  const port = await openWaylandRuntime(runtime as unknown as Runtime, new AbortController().signal)

  expect(calls).toContain(`chmod:${WAYLAND_RUNTIME_DIR}:700`)
  expect(calls).toContain(`dirHandle:${WAYLAND_RUNTIME_DIR}`)
  expect(calls).toContain(`listen:7:${WAYLAND_SOCKET_NAME}`)
  expect(writeFileCalls).toBe(0)
  const keymap = new TextEncoder().encode('xkb_keymap {};\0')
  expect(await port.createKeymap(keymap)).toBe('keymap-transfer-1')
  expect(createdMemfdBytes).toBe(keymap)
  expect(calls).toContain(`createMemfd:${WAYLAND_KEYMAP_NAME}:${keymap.byteLength}`)
  // Display stays lazy until openDisplay() or graphics() is called.
  expect(displayOpened).toBe(false)

  const display = await port.openDisplay()
  expect(displayOpened).toBe(true)

  const initialCanvas = {} as HTMLCanvasElement
  const nextCanvas = {} as HTMLCanvasElement
  const surface = display.createSurface(initialCanvas)
  expect(await surface.rebindSink(nextCanvas)).toEqual({ republished: true, retainedLost: false })
  expect(reboundCanvases).toEqual([nextCanvas])

  await port.close()
  await expect(port.createKeymap(keymap)).rejects.toThrow('closed')
  expect(listenerClosed).toBe(true)
  expect(leaseReleased).toBe(true)
})

const SYMLINK_COMPONENTS = ['/run', '/run/user', WAYLAND_RUNTIME_DIR] as const
const TARGET_DIR = 'home/user/target'
const TARGET_MODE = 0o755

for (const component of SYMLINK_COMPONENTS) {
  test(`openWaylandRuntime refuses symlink at ${component} and leaves its target untouched`, async () => {
    const { disk, fs, runtime } = fixture()
    const statFollows: { readonly path: string; readonly follow?: boolean }[] = []
    let chmodCalls = 0
    let dirHandleCalls = 0
    let listenCalls = 0

    await rooted(await disk, async (root) => {
      await root.mkdir('home', { mode: TARGET_MODE })
      await root.mkdir('home/user', { mode: TARGET_MODE })
      await root.mkdir(TARGET_DIR, { mode: TARGET_MODE })
      if (component === '/run/user' || component === WAYLAND_RUNTIME_DIR) {
        await root.mkdir('run', { mode: TARGET_MODE })
      }
      if (component === WAYLAND_RUNTIME_DIR) {
        await root.mkdir('run/user', { mode: TARGET_MODE })
      }
      await root.symlink(`/${TARGET_DIR}`, component.slice(1))
    })

    const originalStat = fs.stat
    fs.stat = async (path: string, options?: { readonly follow?: boolean }) => {
      statFollows.push({ path, follow: options?.follow })
      return originalStat(path)
    }
    fs.chmod = async () => {
      chmodCalls++
    }
    fs.directoryHandle = async () => {
      dirHandleCalls++
      return { handle: 1, release() {} }
    }
    runtime.network = async () => ({
      async listenLocal() {
        listenCalls++
        throw new Error('listenLocal must not run')
      },
    })

    const error = await openWaylandRuntime(
      runtime as unknown as Runtime,
      new AbortController().signal,
    ).catch((cause: unknown) => cause)
    expect(error).toEqual(new Error(`${component} is not a directory`))

    expect(statFollows).toContainEqual({ path: component, follow: false })
    expect(chmodCalls).toBe(0)
    expect(dirHandleCalls).toBe(0)
    expect(listenCalls).toBe(0)

    await rooted(await disk, async (root) => {
      const targetInfo = await root.stat(TARGET_DIR, { follow: false })
      expect(targetInfo.mode & 0o777).toBe(TARGET_MODE)
      const entries: string[] = []
      for await (const page of root.readdir(TARGET_DIR)) {
        for (const entry of page) entries.push(new TextDecoder().decode(entry.name))
      }
      expect(entries).toEqual([])
    })
  })
}

test('session.openWayland returns the shared Wayland port bound for PID 1 and tears it down on close', async () => {
  const { session } = fixture()
  await session.open()
  const first = session.openWayland()
  const second = session.openWayland()
  expect(second).toBe(first)
  const port = await first
  expect(await port.createKeymap(new Uint8Array(1))).toBe('mock-keymap-handle')
  await session.close()
})
