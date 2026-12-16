import { expect, test } from 'bun:test'
import type { Runtime } from '@waffle-os/runtime'
import {
  openWaylandRuntime,
  WAYLAND_KEYMAP_NAME,
  WAYLAND_RUNTIME_DIR,
  WAYLAND_SOCKET_NAME,
} from '../../src/session/wayland'
import { fixture } from './fixture'

test('openWayland prepares /run/user/1000 (0700), binds wayland-0, keeps display lazy until openDisplay/graphics, and tears down on close', async () => {
  const { fs, runtime } = fixture()
  const calls: string[] = []
  let displayOpened = false
  let listenerClosed = false
  let leaseReleased = false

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
    return {
      createGraphicsSession() {
        return { revoke() {} }
      },
      createSurface() {
        return { id: 1, async presentShm() {}, unmap() {}, dispose() {} }
      },
      async stageRevision(group: number, revision: number) {
        return { group, revision, latchedRevision: revision, applied: true }
      },
    }
  }

  const port = await openWaylandRuntime(runtime as unknown as Runtime, new AbortController().signal)

  expect(calls).toContain(`chmod:${WAYLAND_RUNTIME_DIR}:700`)
  expect(calls).toContain(`dirHandle:${WAYLAND_RUNTIME_DIR}`)
  expect(calls).toContain(`listen:7:${WAYLAND_SOCKET_NAME}`)
  expect(writeFileCalls).toBe(0)
  expect(createdMemfdBytes).toBeDefined()
  expect(createdMemfdBytes![createdMemfdBytes!.byteLength - 1]).toBe(0)
  expect(calls).toContain(`createMemfd:${WAYLAND_KEYMAP_NAME}:${createdMemfdBytes!.byteLength}`)
  expect(port.keymapHandle).toBe('keymap-transfer-1')
  expect(port.keymapSize).toBe(createdMemfdBytes!.byteLength)
  expect(port.keymapSize).toBeGreaterThan(100)
  // Display stays lazy until openDisplay() or graphics() is called.
  expect(displayOpened).toBe(false)

  await port.openDisplay()
  expect(displayOpened).toBe(true)

  await port.close()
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
  expect(port.keymapHandle).toBe('mock-keymap-handle')
  await session.close()
})
