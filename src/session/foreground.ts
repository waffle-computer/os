import type {
  CommandLeaderExit,
  GraphicsSession,
  Runtime,
  RuntimeTerminal,
  RunningCommand,
} from '@waffle-os/runtime'

export const LeaderExit = {
  Join: 'join',
  Stop: 'stop',
} as const satisfies Record<string, CommandLeaderExit>

export interface CommandConfig {
  cwd: string
  env: Record<string, string>
  graphics?: GraphicsSession
  onLeaderExit?: CommandLeaderExit
}

export interface LaunchOptions {
  cwd?: string
  env?: Readonly<Record<string, string>>
  unset?: Iterable<string>
  signal?: AbortSignal
  onLeaderExit?: CommandLeaderExit
}
export const Exit = {
  Cancelled: 'cancelled',
  Failed: 'start-failed',
  Signaled: 'signaled',
  Exited: 'exited',
} as const
export const cancelled = { kind: Exit.Cancelled } as const
const MAX_DIMENSION = 0xffff
const INPUT_CAPACITY = 1024 * 1024

export function environment(defaults: Record<string, string>, options: LaunchOptions) {
  const env = { ...defaults, ...options.env }
  for (const key of options.unset ?? []) delete env[key]
  return env
}

export async function awaitResult(command: RunningCommand, signal: AbortSignal) {
  const stop = () => {
    // kill() returns the same outcome we await below.
    void Promise.resolve(command.kill()).catch(() => {})
  }
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  try {
    return await command.result
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

async function readOutput(
  tty: RuntimeTerminal,
  write: (bytes: Uint8Array) => void | Promise<void>,
) {
  const reader = tty.output.getReader()
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) return
      await write(chunk.value)
    }
  } finally {
    reader.releaseLock()
  }
}

class Input {
  private pending = 0
  private writes = Promise.resolve()
  private closed = false

  constructor(
    readonly tty: RuntimeTerminal,
    readonly signal: AbortSignal,
  ) {}

  send(bytes: Uint8Array) {
    if (this.closed || this.signal.aborted || !bytes.length) return Promise.resolve()
    if (this.pending + bytes.length > INPUT_CAPACITY)
      return Promise.reject(new Error('Input queue full. Paste a smaller block.'))
    this.pending += bytes.length
    const sent = this.writes
      .then(() => this.write(bytes))
      .finally(() => {
        this.pending -= bytes.length
      })
    this.writes = sent.catch(() => {})
    return sent
  }

  private async writable() {
    try {
      await this.tty.writable()
    } catch (error) {
      if (!this.closed && !this.signal.aborted) throw error
    }
  }

  private async write(bytes: Uint8Array) {
    let offset = 0
    while (!this.closed && !this.signal.aborted && offset < bytes.length) {
      const count = this.tty.write(bytes.subarray(offset))
      if (count) offset += count
      else await this.writable()
    }
  }

  close() {
    this.closed = true
    this.tty.close()
    return this.writes
  }
}

const valid = (n: number) => Number.isInteger(n) && n > 0 && n <= MAX_DIMENSION

export class Foreground {
  private grid = { cols: 80, rows: 24 }
  private input?: Input
  output?: (bytes: Uint8Array) => void | Promise<void>

  get geometry() {
    return { ...this.grid }
  }

  get attached() {
    return this.input !== undefined && !this.input.signal.aborted
  }

  resize(cols: number, rows: number) {
    if (!valid(cols) || !valid(rows)) return
    this.grid = { cols, rows }
    this.input?.tty.resize(cols, rows)
  }

  send(bytes: Uint8Array) {
    return this.input?.send(bytes) ?? Promise.resolve()
  }

  async run(
    runtime: Runtime,
    path: string,
    args: readonly string[],
    options: CommandConfig,
    stop: AbortSignal,
  ) {
    const failed = new AbortController()
    const signal = AbortSignal.any([stop, failed.signal])
    if (signal.aborted) return cancelled
    const tty = runtime.openTerminal(this.grid)
    const input = new Input(tty, signal)
    const reader = readOutput(tty, this.output ?? (() => {})).catch((error) => failed.abort(error))
    try {
      const { cwd, env, graphics, onLeaderExit } = options
      const command = runtime.spawn(path, args, {
        cwd,
        env,
        ...(graphics ? { graphics } : {}),
        ...(onLeaderExit ? { onLeaderExit } : {}),
        terminal: tty,
      })
      this.input = input
      const result = await awaitResult(command, signal)
      if (signal.aborted || !result.exit) return cancelled
      return result.exit
    } finally {
      this.input = undefined
      await Promise.all([input.close(), reader])
      failed.signal.throwIfAborted()
    }
  }
}
