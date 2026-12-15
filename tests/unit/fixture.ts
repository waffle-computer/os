import type {
  Runtime,
  RootedFilesystem,
  RuntimeOptions,
  RuntimeSupport,
  WorkspaceReleaseRequest,
} from '@waffle-os/runtime'
import { createTestFilesystem } from '@waffle-os/runtime/testing/filesystem'
import { afterEach } from 'bun:test'
import type { Image } from '../../src/session/catalog'
import { Session } from '../../src/session/session'
import { Refusal } from '../../src/session/state'
import { WORKSPACE } from '../../src/session/storage'

export const support = { worker: true, sharedArrayBuffer: true, webgpu: false }
export const busy = Object.assign(new Error('Workspace busy'), { code: 'WORKSPACE_BUSY' })

const disks = new Set<ReturnType<typeof createTestFilesystem>>()
afterEach(async () => {
  for (const disk of disks) await (await disk).dispose()
  disks.clear()
})
export function fixture(
  image: Image = {
    units: [],
    id: '0'.repeat(64),
    host: 8,
    release: 'test',
    urls: {},
    archiveUrl: 'https://packages.waffleos.dev/v1/program-releases/test/python-stdlib.tgz',
    archive: {
      cpython: '0'.repeat(40),
      argv0: '/cross-build/wasm32-wasip1/python.wasm',
      sha256: '0'.repeat(64),
      compressedBytes: 0,
      tarBytes: 0,
      payloadFiles: 0,
      payloadBytes: 0,
    },
  },
) {
  const disk = createTestFilesystem({ storage: 'disk' })
  disks.add(disk)
  const events: string[] = []
  const options: RuntimeOptions[] = []
  const root = {
    async unlink(path: string, { recursive }: { recursive: boolean }) {
      events.push(`unlink ${path} ${recursive}`)
      return true
    },
    async sync() {
      events.push('sync')
      return { kind: 'durable' }
    },
    async close() {
      events.push('root closed')
    },
  }
  const fs = {
    vfs: { storage: 'opfs' },
    ownershipLost: false,
    onOwnershipLost: undefined as (() => void) | undefined,
    async ready() {
      if (!fs.onOwnershipLost) throw new Error('Missing loss handler')
      events.push('ready')
    },
    async stat(_path: string): Promise<{ kind: string } | undefined> {
      return { kind: 'file' }
    },
    async mkdirp(path: string) {
      events.push(`mkdir ${path}`)
      const handle = await (await disk).root('/')
      try {
        await handle.mkdir(path.slice(1), { recursive: true })
      } finally {
        await handle.close()
      }
    },
    async root(path: string, { symlinks }: { symlinks: string }) {
      const handle = await (await disk).root(path, { symlinks: symlinks as 'reject' })
      const unlink = handle.unlink.bind(handle)
      const sync = handle.sync.bind(handle)
      const close = handle.close.bind(handle)
      let reset = false
      handle.unlink = async (name, opts) => {
        if (name === 'home/user') {
          reset = true
          events.push('root / reject')
          await root.unlink(name, { recursive: Boolean(opts?.recursive) })
        }
        return unlink(name, opts)
      }
      handle.sync = async () => {
        if (reset && (await root.sync()).kind !== 'durable') throw new Error('volatile')
        return sync()
      }
      handle.close = async () => {
        if (reset) await root.close()
        return close()
      }
      return handle as RootedFilesystem
    },
    async flush() {
      events.push('flush')
    },
    async drain() {
      events.push('drain')
    },
    async chmod(_path: string, _mode: number) {},
    async writeFile(_path: string, _data: Uint8Array | string, _opts?: { mode?: number }) {},
    async directoryHandle(_path: string) {
      return {
        handle: 1,
        release() {},
      }
    },
    async createReadRectsPort() {
      const channel = new MessageChannel()
      channel.port1.close()
      return channel.port2
    },
  }
  const runtime = {
    filesystem: fs,
    async network() {
      return {
        async listenLocal(_opts: { directory: number; name: string }) {
          const channel = new MessageChannel()
          return {
            port: channel.port2,
            async createMemfd(_bytes: Uint8Array, _options?: { readonly name?: string }) {
              return 'mock-keymap-handle'
            },
            async close() {
              channel.port1.close()
              channel.port2.close()
            },
          }
        },
      }
    },
    async display() {
      let nextId = 1
      return {
        createSurface() {
          const id = nextId++
          return {
            id,
            async presentShm() {},
            unmap() {},
            dispose() {},
          }
        },
        async stageRevision(group: number, revision: number) {
          return { group, revision, latchedRevision: revision, applied: true }
        },
      }
    },
    async dispose() {
      events.push('dispose')
    },
  }
  const platform: ConstructorParameters<typeof Session>[0] = {
    image,
    createRuntime(config) {
      options.push(config)
      return runtime as unknown as Runtime
    },
    async probeRuntimeSupport(): Promise<RuntimeSupport> {
      return support
    },
    async requestTakeover() {
      return { status: 'busy', reason: Refusal.Unresponsive }
    },
  }
  const session = new Session(platform)
  function release(signal = new AbortController().signal) {
    const request: WorkspaceReleaseRequest = { workspace: WORKSPACE, signal }
    return options.at(-1)!.workspaceOwnership!.onReleaseRequest!(request)
  }
  return { disk, session, platform, runtime, options, fs, root, events, release }
}
