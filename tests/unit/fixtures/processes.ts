import type { RootedFilesystem } from '@waffle-os/runtime'
import type { ProcessFiles } from '../../../src/session/terminals/login-shell'
import type { fixture } from '../fixture'

const encode = (text: string) => new TextEncoder().encode(text)

/** The device numbers of `/dev/console`, which is the first terminal, and of the one for the window. */
export const ON_CONSOLE = 0x8800
export const ON_WINDOW = 0x8801
export const NOWHERE = 0

interface Child {
  readonly terminal: number
  readonly state?: string
  readonly session?: number
}
/** Init's children by PID. A session of its own is the usual one. */
export type Processes = Map<number, Child>

function processFiles(processes: Processes): ProcessFiles {
  const root = {
    async *readdir() {
      yield [1, ...processes.keys()].map((pid) => ({ name: encode(String(pid)) }))
      yield [{ name: encode('self') }]
    },
    async close() {},
  }
  return {
    root: async () => root as unknown as RootedFilesystem,
    async readFile(path) {
      const pid = Number(path.split('/')[2])
      if (pid === 1) return encode('1 (init) S 0 1 1 0 -1')
      const found = processes.get(pid)
      if (!found) return undefined
      const { state = 'S', session = pid, terminal } = found
      return encode(`${pid} (-ba) sh) ${state} 1 ${pid} ${session} ${terminal} -1`)
    },
  }
}

/** `/proc` of `fs` shows `processes`. */
export function serveProcesses(fs: ReturnType<typeof fixture>['fs'], processes: Processes): void {
  const files = processFiles(processes)
  const root = fs.root.bind(fs)
  Object.assign(fs, {
    readFile: files.readFile,
    root: (path: string, options: { symlinks: 'reject' }) =>
      path === '/proc' ? files.root(path, options) : root(path, options),
  })
}
