import { expect, test } from 'bun:test'
import {
  WAYLAND_KEYMAP_NAME,
  WAYLAND_RUNTIME_DIR,
  WAYLAND_SOCKET_NAME,
} from '../../src/session/wayland'
import { fixture } from './fixture'

test('openWayland prepares /run/user/1000 (0700), binds wayland-0, keeps display lazy, and tears down on close', async () => {
  const { session, fs, runtime } = fixture()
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
      createSurface() {
        return { id: 1, async presentShm() {}, unmap() {}, dispose() {} }
      },
      async stageRevision(group: number, revision: number) {
        return { group, revision, latchedRevision: revision, applied: true }
      },
    }
  }

  await session.open()
  const first = session.openWayland()
  const second = session.openWayland()
  expect(second).toBe(first)
  const port = await first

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
  // Display must stay lazy until first mapped surface calls openDisplay().
  expect(displayOpened).toBe(false)

  await port.openDisplay()
  expect(displayOpened).toBe(true)

  await session.close()
  expect(listenerClosed).toBe(true)
  expect(leaseReleased).toBe(true)
})

test('openWayland refuses symlink or non-directory on any ancestor of /run/user/1000', async () => {
  const { session, fs } = fixture()
  await session.open()
  fs.stat = async (path) => (path === '/run/user' ? { kind: 'symlink' } : { kind: 'dir' })
  await expect(session.openWayland()).rejects.toThrow('/run/user is not a directory')
  await session.close()
})
