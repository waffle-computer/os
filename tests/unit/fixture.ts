import type {
  Runtime,
  RuntimeOptions,
  RuntimeSupport,
  WorkspaceReleaseRequest,
} from '@waffle-os/runtime'
import type { ProgramHandle, ProgramPackage } from '@waffle-os/runtime/programs'
import { Session } from '../../src/session/session'
import { Refusal } from '../../src/session/state'
import { WORKSPACE } from '../../src/session/storage'

export const support = { worker: true, sharedArrayBuffer: true, webgpu: false }
export const busy = Object.assign(new Error('Workspace busy'), { code: 'WORKSPACE_BUSY' })

export function fixture() {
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
    async resolvePath(_path: string): Promise<{ kind: string } | undefined> {
      return undefined
    },
    async mkdirp(path: string) {
      events.push(`mkdir ${path}`)
    },
    async root(path: string, { symlinks }: { symlinks: string }) {
      events.push(`root ${path} ${symlinks}`)
      return root
    },
    async flush() {
      events.push('flush')
    },
    async drain() {
      events.push('drain')
    },
  }
  const runtime = {
    filesystem: fs,
    programs: {
      path: ['/bin', '/usr/bin'],
      status: (): readonly ProgramHandle[] => [],
      async onDemand(...packages: ProgramPackage[]) {
        events.push('register ' + packages.map((pkg) => pkg.name).join(' '))
      },
      async preload(pkg: ProgramPackage) {
        events.push('preload ' + pkg.name)
      },
      get(_path: string): { preload(): Promise<void> } | undefined {
        return undefined
      },
    },
    mounts: {
      async mount({ at }: { at: string }) {
        events.push(`mount ${at}`)
      },
    },
    async dispose() {
      events.push('dispose')
    },
  }
  const platform: ConstructorParameters<typeof Session>[0] = {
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
  return { session, platform, runtime, options, fs, root, events, release }
}
