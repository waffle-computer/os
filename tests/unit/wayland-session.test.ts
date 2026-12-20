import { expect, test } from 'bun:test'
import type { Runtime } from '@waffle-os/runtime'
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

test('openWaylandRuntime refuses symlink or non-directory on any ancestor of /run/user/1000', async () => {
  const { fs, runtime } = fixture()
  fs.stat = async (path) => (path === '/run/user' ? { kind: 'symlink' } : { kind: 'dir' })
  await expect(
    openWaylandRuntime(runtime as unknown as Runtime, new AbortController().signal),
  ).rejects.toThrow('/run/user is not a directory')
})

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
