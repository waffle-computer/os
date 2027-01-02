import type {
  LocalSocketEvent,
  LocalSocketRequest,
  PowerAction,
  Runtime,
  RuntimeLocalListener,
  RuntimeNetwork,
} from '@waffle-os/runtime'
import { encode } from './disk'
import {
  dispatchHostCommand,
  ExitCode,
  type HostCommandDelegate,
  type HostCommandWriter,
} from './host-commands'
import { DIRECTORY } from './storage'
import { INIT_PID } from './terminals/login-shell'

export const HOST_SOCKET_DIR = '/run'
export const HOST_SOCKET_NAME = 'waffle-host.sock'
export const HOST_SOCKET_PATH = `${HOST_SOCKET_DIR}/${HOST_SOCKET_NAME}`

const GUEST_UID = 1000
const GUEST_GID = 1000
const HOST_CREDENTIALS = Object.freeze({ pid: INIT_PID, uid: GUEST_UID, gid: GUEST_GID })

const LocalOp = {
  Send: 'send',
  Receive: 'receive',
  Close: 'close',
  Accepted: 'accepted',
  Reply: 'reply',
} as const

const FrameType = {
  Stdout: 'stdout',
  Stderr: 'stderr',
  Exit: 'exit',
  Error: 'error',
  Cancel: 'cancel',
} as const

const LifecycleRole = 'init-lifecycle'
const LifecycleState = {
  Pending: 'pending',
  Connected: 'connected',
  Disconnected: 'disconnected',
} as const
type LifecycleState = (typeof LifecycleState)[keyof typeof LifecycleState]
export const LifecycleEvent = {
  OpenTty: 'open-tty',
  CloseTty: 'close-tty',
  Shutdown: 'shutdown',
  TtyStarted: 'tty-started',
  TtyExited: 'tty-exited',
  TtyFailed: 'tty-failed',
} as const

const MAX_CLIENTS = 32
export const MAX_REQUEST_BYTES = 16 * 1024
export const MAX_PENDING_LIFECYCLE_COMMANDS = 64
const MAX_OUTBOUND_BYTES = 64 * 1024
const MAX_SEND_CHUNK = 32 * 1024
const MAX_FRAME_TEXT_CHARS = 16 * 1024
const LAST_BMP_CODE_POINT = 0xffff
const READ_CHUNK_BYTES = 4096
const NEWLINE_BYTE = 0x0a
const WRITE_DEADLINE_MS = 5_000

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export interface BootLifecycleContext {
  readonly initImageGeneration: number
  readonly consoleTty: string
  readonly consoleGeneration: number
}

export type InitLifecycleEvent =
  | {
      readonly event: typeof LifecycleEvent.TtyStarted
      readonly tty: string
      readonly generation: number
      readonly pid: number
    }
  | {
      readonly event: typeof LifecycleEvent.TtyExited
      readonly tty: string
      readonly generation: number
      readonly pid: number
      readonly status: number
    }
  | {
      readonly event: typeof LifecycleEvent.TtyFailed
      readonly tty: string
      readonly generation: number
      readonly error: string
      readonly errno?: number
    }

export interface HostControlCallbacks {
  readonly commands: HostCommandDelegate
  readonly onLifecycleEvent: (event: InitLifecycleEvent) => void
  readonly onLifecycleDisconnected?: () => void
}

type AcceptedEvent = Extract<LocalSocketEvent, { readonly op: typeof LocalOp.Accepted }>
type ReplyEvent = Extract<LocalSocketEvent, { readonly op: typeof LocalOp.Reply }>

interface ClientConnection {
  readonly id: number
  readonly pid: number
  readonly generation?: number
  readonly abort: AbortController
  closed: boolean
  isLifecycle: boolean
  inBytes: Uint8Array
  outQueue: Uint8Array[]
  outBufferedBytes: number
  drainDone?: Promise<void>
}

type HostClientPayload =
  | {
      readonly op: typeof LocalOp.Receive
      readonly client: number
      readonly length: number
      readonly capacity: number
    }
  | { readonly op: typeof LocalOp.Send; readonly client: number; readonly data: Uint8Array }
  | { readonly op: typeof LocalOp.Close; readonly client: number }

class HostPortClient {
  private readonly pending = new Map<
    number,
    { readonly resolve: (reply: ReplyEvent) => void; readonly reject: (error: Error) => void }
  >()
  private nextId = 1
  private closed = false

  constructor(
    private readonly port: MessagePort,
    private readonly onAccepted: (accepted: AcceptedEvent) => void,
  ) {
    this.port.onmessage = (event: MessageEvent<LocalSocketEvent>) => this.handleMessage(event.data)
    this.port.start()
  }

  receive(client: number, length: number): Promise<ReplyEvent> {
    return this.request({ op: LocalOp.Receive, client, length, capacity: 0 })
  }

  send(client: number, data: Uint8Array): Promise<ReplyEvent> {
    return this.request({ op: LocalOp.Send, client, data })
  }

  closeClient(client: number): Promise<ReplyEvent> {
    return this.request({ op: LocalOp.Close, client })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.port.onmessage = null
    const err = new Error('Host control socket port closed')
    for (const waiter of this.pending.values()) waiter.reject(err)
    this.pending.clear()
    try {
      this.port.close()
    } catch {
      // Best effort.
    }
  }

  private request(payload: HostClientPayload): Promise<ReplyEvent> {
    if (this.closed) return Promise.reject(new Error('Host control socket port closed'))
    const id = this.nextId++
    const message: LocalSocketRequest = { id, ...payload }
    return new Promise<ReplyEvent>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try {
        this.port.postMessage(message)
      } catch (error) {
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private handleMessage(msg: LocalSocketEvent | undefined): void {
    if (!msg || this.closed) return
    if (msg.op === LocalOp.Accepted) {
      this.onAccepted(msg)
      return
    }
    const waiter = this.pending.get(msg.id)
    if (!waiter) return
    this.pending.delete(msg.id)
    waiter.resolve(msg)
  }
}

function concatBytes(first: Uint8Array, second: Uint8Array): Uint8Array {
  if (!first.byteLength) return second
  if (!second.byteLength) return first
  const merged = new Uint8Array(first.byteLength + second.byteLength)
  merged.set(first, 0)
  merged.set(second, first.byteLength)
  return merged
}

function parseJsonObject(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line)
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
    return value as Record<string, unknown>
  } catch {
    return undefined
  }
}

function parseLifecycleEvent(obj: Record<string, unknown>): InitLifecycleEvent | undefined {
  const { event, tty, generation } = obj
  if (typeof event !== 'string' || typeof tty !== 'string') return undefined
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation)) return undefined
  if (event === LifecycleEvent.TtyStarted && typeof obj.pid === 'number') {
    return { event, tty, generation, pid: obj.pid }
  }
  if (
    event === LifecycleEvent.TtyExited &&
    typeof obj.pid === 'number' &&
    typeof obj.status === 'number'
  ) {
    return { event, tty, generation, pid: obj.pid, status: obj.status }
  }
  if (event === LifecycleEvent.TtyFailed && typeof obj.error === 'string') {
    const errno =
      typeof obj.errno === 'number' && Number.isSafeInteger(obj.errno) ? obj.errno : undefined
    return { event, tty, generation, error: obj.error, errno }
  }
  return undefined
}

function sendWithDeadline<T>(work: Promise<T>, deadlineMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Host socket write timed out')), deadlineMs)
    work.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

async function ensureRunDirectory(runtime: Runtime): Promise<void> {
  const existing = await runtime.filesystem.stat(HOST_SOCKET_DIR, { follow: false })
  if (existing && existing.kind !== DIRECTORY) {
    throw new Error(`${HOST_SOCKET_DIR} is not a directory`)
  }
  if (!existing) await runtime.filesystem.mkdirp(HOST_SOCKET_DIR)
}

export class HostControlServer {
  private readonly portClient: HostPortClient
  private readonly clients = new Map<number, ClientConnection>()
  private readonly bootContextDeferred = Promise.withResolvers<BootLifecycleContext>()
  private readonly pendingLifecycleCommands: string[] = []
  private lifecycleState: LifecycleState = LifecycleState.Pending
  private lifecycleConn?: ClientConnection
  private closed = false
  private closing?: Promise<void>

  constructor(
    private readonly listener: RuntimeLocalListener,
    private readonly releaseLease: () => void,
    private readonly callbacks: HostControlCallbacks,
  ) {
    void this.bootContextDeferred.promise.catch(() => {})
    this.portClient = new HostPortClient(listener.port, (accepted) => this.onAccepted(accepted))
  }

  static async bind(
    runtime: Runtime,
    callbacks: HostControlCallbacks,
    signal: AbortSignal,
    networkPromise?: Promise<RuntimeNetwork>,
  ): Promise<HostControlServer> {
    signal.throwIfAborted()
    await ensureRunDirectory(runtime)
    signal.throwIfAborted()
    const lease = await runtime.filesystem.directoryHandle(HOST_SOCKET_DIR)
    let listener: RuntimeLocalListener | undefined
    try {
      const network = await (networkPromise ?? runtime.network())
      signal.throwIfAborted()
      listener = await network.listenLocal({
        directory: lease.handle,
        name: HOST_SOCKET_NAME,
        credentials: HOST_CREDENTIALS,
      })
      signal.throwIfAborted()
      return new HostControlServer(listener, () => lease.release(), callbacks)
    } catch (error) {
      await listener?.close().catch(() => {})
      lease.release()
      throw error
    }
  }

  get lifecycleConnected(): boolean {
    return (
      this.lifecycleState === LifecycleState.Connected &&
      this.lifecycleConn !== undefined &&
      !this.lifecycleConn.closed
    )
  }

  get lifecycleAvailable(): boolean {
    return !this.closed && this.lifecycleState !== LifecycleState.Disconnected
  }

  setBootContext(context: BootLifecycleContext): void {
    this.bootContextDeferred.resolve(context)
  }

  failBootContext(error: unknown): void {
    this.bootContextDeferred.reject(error)
  }

  sendOpenTty(tty: string, generation: number): Promise<boolean> {
    const line = JSON.stringify({ event: LifecycleEvent.OpenTty, tty, generation }) + '\n'
    return this.sendLifecycleLine(line, true)
  }

  sendCloseTty(tty: string, generation: number): Promise<boolean> {
    const line = JSON.stringify({ event: LifecycleEvent.CloseTty, tty, generation }) + '\n'
    return this.sendLifecycleLine(line, true)
  }

  sendShutdown(mode: PowerAction, timeoutMs?: number): Promise<boolean> {
    const payload =
      timeoutMs === undefined
        ? { event: LifecycleEvent.Shutdown, mode }
        : { event: LifecycleEvent.Shutdown, mode, timeout_ms: timeoutMs }
    return this.sendLifecycleLine(JSON.stringify(payload) + '\n', false)
  }

  private async sendLifecycleLine(line: string, allowQueue: boolean): Promise<boolean> {
    if (this.closed || this.lifecycleState === LifecycleState.Disconnected) return false
    if (this.lifecycleState === LifecycleState.Pending) {
      if (!allowQueue || this.pendingLifecycleCommands.length >= MAX_PENDING_LIFECYCLE_COMMANDS) {
        return false
      }
      this.pendingLifecycleCommands.push(line)
      return true
    }
    const conn = this.lifecycleConn
    if (!conn || conn.closed) return false
    return this.enqueueOutbound(conn, encode(line))
  }

  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closed = true
    this.lifecycleState = LifecycleState.Disconnected
    this.bootContextDeferred.reject(new Error('Host control server closed'))
    this.pendingLifecycleCommands.length = 0
    for (const conn of Array.from(this.clients.values())) {
      this.dropClient(conn)
    }
    this.portClient.close()
    this.closing = Promise.resolve()
      .then(() => this.listener.close().catch(() => {}))
      .finally(() => this.releaseLease())
    return this.closing
  }

  private onAccepted(accepted: AcceptedEvent): void {
    if (this.closed || this.clients.size >= MAX_CLIENTS) {
      void this.portClient.closeClient(accepted.client).catch(() => {})
      return
    }
    const conn: ClientConnection = {
      id: accepted.client,
      pid: accepted.credentials.pid,
      generation: accepted.generation,
      abort: new AbortController(),
      closed: false,
      isLifecycle: false,
      inBytes: new Uint8Array(0),
      outQueue: [],
      outBufferedBytes: 0,
    }
    this.clients.set(conn.id, conn)
    void this.serveClient(conn)
  }

  private dropClient(conn: ClientConnection): void {
    if (conn.closed) return
    conn.closed = true
    conn.abort.abort()
    conn.outQueue.length = 0
    conn.outBufferedBytes = 0
    this.clients.delete(conn.id)
    if (this.lifecycleConn === conn) {
      this.lifecycleConn = undefined
      this.lifecycleState = LifecycleState.Disconnected
      this.pendingLifecycleCommands.length = 0
      if (!this.closed) this.callbacks.onLifecycleDisconnected?.()
    }
    void this.portClient.closeClient(conn.id).catch(() => {})
  }

  private async readLine(conn: ClientConnection): Promise<string | undefined> {
    for (;;) {
      const nl = conn.inBytes.indexOf(NEWLINE_BYTE)
      if (nl >= 0) {
        if (nl + 1 > MAX_REQUEST_BYTES) {
          throw new Error('request exceeds 16 KiB limit')
        }
        const lineBytes = conn.inBytes.subarray(0, nl)
        conn.inBytes = conn.inBytes.slice(nl + 1)
        return utf8Decoder.decode(lineBytes)
      }
      if (conn.inBytes.byteLength >= MAX_REQUEST_BYTES) {
        throw new Error('request exceeds 16 KiB limit')
      }
      const reply = await this.portClient.receive(conn.id, READ_CHUNK_BYTES)
      if (conn.closed || reply.errno !== 0 || !reply.data || reply.data.byteLength === 0) {
        conn.inBytes = new Uint8Array(0)
        return undefined
      }
      conn.inBytes = concatBytes(conn.inBytes, reply.data)
    }
  }

  private async enqueueOutbound(conn: ClientConnection, bytes: Uint8Array): Promise<boolean> {
    if (conn.closed || this.closed) return false
    if (conn.outBufferedBytes + bytes.byteLength > MAX_OUTBOUND_BYTES) {
      this.dropClient(conn)
      return false
    }
    conn.outQueue.push(bytes)
    conn.outBufferedBytes += bytes.byteLength
    conn.drainDone ??= this.drainOutbound(conn)
    return true
  }

  private async flushAndClose(conn: ClientConnection): Promise<void> {
    while (!conn.closed && conn.drainDone) {
      await conn.drainDone
    }
    this.dropClient(conn)
  }

  private async drainOutbound(conn: ClientConnection): Promise<void> {
    try {
      while (!conn.closed && conn.outQueue.length > 0) {
        const frame = conn.outQueue.shift()!
        conn.outBufferedBytes -= frame.byteLength
        await this.writeAll(conn, frame)
      }
    } catch {
      this.dropClient(conn)
    } finally {
      conn.drainDone = undefined
    }
  }

  private async writeAll(conn: ClientConnection, bytes: Uint8Array): Promise<void> {
    let offset = 0
    while (!conn.closed && offset < bytes.byteLength) {
      const end = Math.min(offset + MAX_SEND_CHUNK, bytes.byteLength)
      const slice = bytes.subarray(offset, end)
      const reply = await sendWithDeadline(this.portClient.send(conn.id, slice), WRITE_DEADLINE_MS)
      if (reply.errno !== 0 || !reply.count || reply.count <= 0) {
        throw new Error(`local send failed (errno ${reply.errno})`)
      }
      offset += reply.count
    }
  }

  private async serveClient(conn: ClientConnection): Promise<void> {
    try {
      const firstLine = await this.readLine(conn)
      if (!firstLine) {
        this.dropClient(conn)
        return
      }
      const parsed = parseJsonObject(firstLine)
      if (!parsed) {
        await this.enqueueOutbound(
          conn,
          encode(
            JSON.stringify({
              type: FrameType.Error,
              message: 'invalid JSON request',
              code: ExitCode.Usage,
            }) + '\n',
          ),
        )
        await this.flushAndClose(conn)
        return
      }
      if (parsed.role === LifecycleRole) {
        await this.handleLifecycleRegistration(conn)
        return
      }
      await this.handleCommandRequest(conn, parsed)
    } catch {
      this.dropClient(conn)
    }
  }

  private async handleLifecycleRegistration(conn: ClientConnection): Promise<void> {
    if (conn.pid !== INIT_PID || this.lifecycleState !== LifecycleState.Pending) {
      await this.rejectLifecycle(conn)
      return
    }
    let context: BootLifecycleContext
    try {
      context = await this.bootContextDeferred.promise
    } catch {
      this.dropClient(conn)
      return
    }
    if (
      conn.closed ||
      this.lifecycleState !== LifecycleState.Pending ||
      conn.generation !== context.initImageGeneration
    ) {
      await this.rejectLifecycle(conn)
      return
    }
    conn.isLifecycle = true
    this.lifecycleState = LifecycleState.Connected
    this.lifecycleConn = conn
    const reply = JSON.stringify({
      ok: true,
      console: { tty: context.consoleTty, generation: context.consoleGeneration },
    })
    await this.enqueueOutbound(conn, encode(reply + '\n'))
    const queued = this.pendingLifecycleCommands.splice(0)
    for (const line of queued) {
      if (conn.closed) break
      await this.enqueueOutbound(conn, encode(line))
    }
    await this.readLifecycleLoop(conn)
  }

  private async rejectLifecycle(conn: ClientConnection): Promise<void> {
    const reply = JSON.stringify({ ok: false, error: 'unauthorized init-lifecycle peer' })
    await this.enqueueOutbound(conn, encode(reply + '\n'))
    await this.flushAndClose(conn)
  }

  private async readLifecycleLoop(conn: ClientConnection): Promise<void> {
    try {
      while (!conn.closed) {
        const line = await this.readLine(conn)
        if (line === undefined) break
        if (!line.trim()) continue
        const parsed = parseJsonObject(line)
        const event = parsed ? parseLifecycleEvent(parsed) : undefined
        if (event) this.callbacks.onLifecycleEvent(event)
      }
    } finally {
      this.dropClient(conn)
    }
  }

  private createCommandWriter(conn: ClientConnection): HostCommandWriter {
    const sendStream = async (
      type: typeof FrameType.Stdout | typeof FrameType.Stderr,
      text: string,
    ) => {
      let offset = 0
      while (offset < text.length && !conn.abort.signal.aborted) {
        let end = Math.min(text.length, offset + MAX_FRAME_TEXT_CHARS)
        // Each NDJSON frame must decode independently, even across a title's surrogate pair.
        if (text.codePointAt(end - 1)! > LAST_BMP_CODE_POINT) end--
        const chunk = text.slice(offset, end)
        const ok = await this.enqueueOutbound(
          conn,
          encode(JSON.stringify({ type, data: chunk }) + '\n'),
        )
        if (!ok) return
        offset = end
        if (offset < text.length) await conn.drainDone
      }
    }
    return {
      stdout: (text) => sendStream(FrameType.Stdout, text),
      stderr: (text) => sendStream(FrameType.Stderr, text),
      exit: async (code) => {
        await this.enqueueOutbound(
          conn,
          encode(JSON.stringify({ type: FrameType.Exit, code }) + '\n'),
        )
      },
      error: async (message, code = ExitCode.Error) => {
        await this.enqueueOutbound(
          conn,
          encode(JSON.stringify({ type: FrameType.Error, message, code }) + '\n'),
        )
      },
    }
  }

  private async watchCommandCancel(conn: ClientConnection): Promise<void> {
    try {
      while (!conn.closed && !conn.abort.signal.aborted) {
        const line = await this.readLine(conn)
        if (line === undefined) {
          conn.abort.abort()
          return
        }
        const parsed = parseJsonObject(line)
        if (parsed?.type === FrameType.Cancel) {
          conn.abort.abort()
          return
        }
      }
    } catch {
      conn.abort.abort()
    }
  }

  private async handleCommandRequest(
    conn: ClientConnection,
    parsed: Record<string, unknown>,
  ): Promise<void> {
    const writer = this.createCommandWriter(conn)
    const { cmd, argv, cwd } = parsed
    if (
      typeof cmd !== 'string' ||
      !Array.isArray(argv) ||
      !argv.every((item) => typeof item === 'string')
    ) {
      await writer.error('invalid hostctl command request', ExitCode.Usage)
      await this.flushAndClose(conn)
      return
    }
    const cancelWatch = this.watchCommandCancel(conn)
    try {
      await dispatchHostCommand(
        { cmd, argv, cwd, pid: conn.pid, signal: conn.abort.signal },
        this.callbacks.commands,
        writer,
      )
    } finally {
      await this.flushAndClose(conn)
      await cancelWatch.catch(() => {})
    }
  }
}
