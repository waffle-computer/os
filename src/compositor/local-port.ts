import type { ClientTransport, Rect, SocketPeer } from './ports'

export const LocalOp = {
  Send: 'send',
  Receive: 'receive',
  Close: 'close',
  Release: 'release',
  RetainFile: 'retainReadFileHandle',
  CloseFile: 'closeReadFileHandle',
  CreatePipe: 'createPipe',
  ReadPipe: 'readPipe',
  WritePipe: 'writePipe',
  CancelPipe: 'cancelPipe',
  Accepted: 'accepted',
  Reply: 'reply',
} as const

const ReadRectsMsg = {
  Request: 'readRects',
  Reply: 'readRectsReply',
  Closed: 'closed',
} as const

const MAX_SEND_CHUNK = 65_536

export interface ReceivedHandleInfo {
  readonly id: string
  readonly readable: boolean
  readonly pipe: boolean
}

export interface TransferPipePair {
  readonly read: string
  readonly write: string
}

export interface LocalReply {
  readonly op: typeof LocalOp.Reply
  readonly id: number
  readonly errno: number
  readonly data?: Uint8Array
  readonly file?: number
  readonly pipe?: TransferPipePair
  readonly count?: number
  readonly handles?: readonly ReceivedHandleInfo[]
  readonly truncated?: boolean
}

export interface AcceptedSocket extends SocketPeer {
  readonly op: typeof LocalOp.Accepted
  readonly client: number
}

type LocalInboundEvent = AcceptedSocket | LocalReply
type LocalRequest = Record<string, unknown> & { readonly data?: Uint8Array }

export class LocalListenerClient {
  readonly #port: MessagePort
  readonly #pending = new Map<
    number,
    { readonly resolve: (reply: LocalReply) => void; readonly reject: (error: Error) => void }
  >()
  readonly #onAccepted: (socket: AcceptedSocket) => void
  #nextId = 1
  #closed = false

  constructor(port: MessagePort, onAccepted: (socket: AcceptedSocket) => void) {
    this.#port = port
    this.#onAccepted = onAccepted
    this.#port.onmessage = (event: MessageEvent<LocalInboundEvent>) => {
      this.#handleMessage(event.data)
    }
    this.#port.start()
  }

  receive(client: number, length: number, capacity: number): Promise<LocalReply> {
    return this.#request({ op: LocalOp.Receive, client, length, capacity })
  }

  send(client: number, data: Uint8Array, handles?: readonly string[]): Promise<LocalReply> {
    return this.#request(
      handles && handles.length > 0
        ? { op: LocalOp.Send, client, data, handles }
        : { op: LocalOp.Send, client, data },
    )
  }

  closeClient(client: number): Promise<LocalReply> {
    return this.#request({ op: LocalOp.Close, client })
  }

  retainReadFileHandle(handle: string): Promise<number> {
    return this.#request({ op: LocalOp.RetainFile, handle }).then((reply) => {
      if (reply.errno !== 0 || typeof reply.file !== 'number') {
        throw new Error(`retainReadFileHandle failed (errno ${reply.errno})`)
      }
      return reply.file
    })
  }

  closeReadFileHandle(file: number): Promise<void> {
    return this.#request({ op: LocalOp.CloseFile, file }).then(() => undefined)
  }

  releaseTransfer(handle: string): Promise<void> {
    return this.#request({ op: LocalOp.Release, handle }).then(() => undefined)
  }

  createPipe(): Promise<TransferPipePair> {
    return this.#request({ op: LocalOp.CreatePipe }).then((reply) => {
      if (reply.errno !== 0 || !reply.pipe) {
        throw new Error(`createPipe failed (errno ${reply.errno})`)
      }
      return reply.pipe
    })
  }

  startReadPipe(
    handle: string,
    maxBytes: number,
  ): { readonly requestId: number; readonly promise: Promise<LocalReply> } {
    return this.#requestTracked({ op: LocalOp.ReadPipe, handle, maxBytes })
  }

  startWritePipe(
    handle: string,
    data: Uint8Array,
  ): { readonly requestId: number; readonly promise: Promise<LocalReply> } {
    return this.#requestTracked({ op: LocalOp.WritePipe, handle, data })
  }

  cancelPipe(request: number): Promise<void> {
    return this.#request({ op: LocalOp.CancelPipe, request }).then(() => undefined)
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#port.onmessage = null
    const error = new Error('Local listener port closed')
    for (const waiter of this.#pending.values()) waiter.reject(error)
    this.#pending.clear()
    try {
      this.#port.close()
    } catch {
      // Best effort.
    }
  }

  #request(payload: LocalRequest): Promise<LocalReply> {
    return this.#requestTracked(payload).promise
  }

  #requestTracked(payload: LocalRequest): {
    readonly requestId: number
    readonly promise: Promise<LocalReply>
  } {
    if (this.#closed) {
      return { requestId: 0, promise: Promise.reject(new Error('Local listener port closed')) }
    }
    const id = this.#nextId++
    const promise = new Promise<LocalReply>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject })
      try {
        this.#postRequest(id, payload)
      } catch (error) {
        this.#pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
    return { requestId: id, promise }
  }

  #postRequest(id: number, payload: LocalRequest): void {
    const { data } = payload
    if (!data || data.byteLength === data.buffer.byteLength) {
      this.#port.postMessage({ id, ...payload })
      return
    }
    // Cloning a view copies its entire buffer. Keep the source for short writes and later pastes.
    const chunk = new Uint8Array(data)
    this.#port.postMessage({ id, ...payload, data: chunk }, [chunk.buffer])
  }

  #handleMessage(msg: LocalInboundEvent | undefined): void {
    if (!msg || this.#closed) return
    if (msg.op === LocalOp.Accepted) {
      this.#onAccepted(msg)
      return
    }
    if (msg.op !== LocalOp.Reply) return
    const waiter = this.#pending.get(msg.id)
    if (!waiter) return
    this.#pending.delete(msg.id)
    waiter.resolve(msg)
  }
}

export interface ReadRectsCall {
  readonly handle: number
  readonly offset: number
  readonly width: number
  readonly height: number
  readonly stride: number
  readonly bytesPerPixel: number
  readonly rects: readonly Rect[]
}

type ReadRectsInbound =
  | {
      readonly type: typeof ReadRectsMsg.Reply
      readonly id: number
      readonly ok: true
      readonly buffer: ArrayBuffer
    }
  | {
      readonly type: typeof ReadRectsMsg.Reply
      readonly id: number
      readonly ok: false
      readonly errno: number
      readonly message: string
    }
  | { readonly type: typeof ReadRectsMsg.Closed }

export class ReadRectsPortClient {
  readonly #port: MessagePort
  readonly #pending = new Map<
    number,
    { readonly resolve: (buffer: ArrayBuffer) => void; readonly reject: (error: Error) => void }
  >()
  #nextId = 1
  #closed = false

  constructor(port: MessagePort) {
    this.#port = port
    this.#port.onmessage = (event: MessageEvent<ReadRectsInbound>) => {
      this.#handleMessage(event.data)
    }
    this.#port.start()
  }

  readRects(request: ReadRectsCall): Promise<ArrayBuffer> {
    if (this.#closed) return Promise.reject(new Error('VFS readRects port is closed'))
    const id = this.#nextId++
    return new Promise<ArrayBuffer>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject })
      try {
        this.#port.postMessage({ type: ReadRectsMsg.Request, id, request })
      } catch (error) {
        this.#pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#port.onmessage = null
    const error = new Error('VFS readRects port is closed')
    for (const waiter of this.#pending.values()) waiter.reject(error)
    this.#pending.clear()
    try {
      this.#port.close()
    } catch {
      // Best effort.
    }
  }

  #handleMessage(msg: ReadRectsInbound | undefined): void {
    if (!msg) return
    if (msg.type === ReadRectsMsg.Closed) {
      this.close()
      return
    }
    if (msg.type !== ReadRectsMsg.Reply) return
    const waiter = this.#pending.get(msg.id)
    if (!waiter) return
    this.#pending.delete(msg.id)
    if (msg.ok) {
      waiter.resolve(msg.buffer)
      return
    }
    waiter.reject(new Error(`${msg.message} (errno ${msg.errno})`))
  }
}

interface OutboundFrame {
  readonly bytes: Uint8Array
  readonly handles?: readonly string[]
  readonly resolve: () => void
  readonly reject: (error: Error) => void
}

export class LocalSocketTransport implements ClientTransport {
  readonly peer: SocketPeer
  readonly #listener: LocalListenerClient
  readonly #clientId: number
  readonly #resolveTransferId: (fd: number) => string | undefined
  readonly #queue: OutboundFrame[] = []
  #draining = false
  #closing = false
  #closed = false

  constructor(
    listener: LocalListenerClient,
    socket: AcceptedSocket,
    resolveTransferId: (fd: number) => string | undefined,
  ) {
    this.#listener = listener
    this.#clientId = socket.client
    this.peer = socket
    this.#resolveTransferId = resolveTransferId
  }

  send(bytes: Uint8Array, fds?: readonly number[]): Promise<void> {
    if (this.#closing || this.#closed) return Promise.reject(new Error('Socket transport closed'))
    const handles: string[] = []
    if (fds) {
      for (const fd of fds) {
        const id = this.#resolveTransferId(fd)
        if (!id) return Promise.reject(new Error(`Unknown transfer fd ${fd}`))
        handles.push(id)
      }
    }
    return new Promise<void>((resolve, reject) => {
      this.#queue.push({
        bytes: bytes.slice(),
        handles: handles.length > 0 ? handles : undefined,
        resolve,
        reject,
      })
      if (!this.#draining) void this.#drain()
    })
  }

  close(): void {
    if (this.#closing || this.#closed) return
    this.#closing = true
    if (!this.#draining && this.#queue.length === 0) {
      this.#finishClose()
    }
  }

  #finishClose(): void {
    if (this.#closed) return
    this.#closed = true
    const err = new Error('Socket transport closed')
    while (this.#queue.length > 0) {
      this.#queue.shift()!.reject(err)
    }
    void this.#listener.closeClient(this.#clientId).catch(() => {})
  }

  async #drain(): Promise<void> {
    this.#draining = true
    try {
      while (!this.#closed && this.#queue.length > 0) {
        const item = this.#queue.shift()!
        await this.#sendFrame(item)
      }
    } finally {
      this.#draining = false
      if (this.#closing) this.#finishClose()
    }
  }

  async #sendFrame(item: OutboundFrame): Promise<void> {
    let offset = 0
    let pendingHandles = item.handles
    try {
      while (offset < item.bytes.byteLength) {
        if (this.#closed) throw new Error('Socket transport closed')
        const end = Math.min(offset + MAX_SEND_CHUNK, item.bytes.byteLength)
        const slice = item.bytes.subarray(offset, end)
        const reply = await this.#listener.send(this.#clientId, slice, pendingHandles)
        pendingHandles = undefined
        if (reply.errno !== 0 || !reply.count || reply.count <= 0) {
          throw new Error(`local send failed (errno ${reply.errno})`)
        }
        offset += reply.count
      }
      item.resolve()
    } catch (error) {
      item.reject(error instanceof Error ? error : new Error(String(error)))
      this.#finishClose()
    }
  }
}
