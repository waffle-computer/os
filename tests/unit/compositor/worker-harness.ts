import {
  CompositorWorkerSession,
  DEFAULT_OUTPUT_CONFIG,
  InterfaceName,
  WlCallbackEvent,
  WlDisplayEvent,
  WlDisplayRequest,
  WorkerInType,
  WorkerOutType,
  type InputTarget,
  type PopupPlacementRequest,
  type SurfaceCommitPayload,
  type ToplevelTarget,
  type WorkerOutMessage,
} from '../../../src/compositor/index'
import { concatWaylandBytes, encodeWaylandReq } from '../../wayland-helpers'

const BYTES_PER_PIXEL = 4
const WORD_BYTES = 4
const FRAME_HEADER_WORDS = 2
const HANG_CAP_MS = 4000
const DISPLAY_OBJECT = 1
/** Above every id that a test gives its objects. */
const FIRST_SYNC_ID = 100_000

/** Rectangles of a buffer that the worker reads, in the memory of the client. */
export interface PixelRead {
  readonly offset: number
  readonly width: number
  readonly stride: number
  readonly rects: readonly {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }[]
}

interface ReadRequest {
  readonly id: number
  readonly request: PixelRead
}

interface ClientEvent {
  readonly objectId: number
  readonly opcode: number
  readonly args: readonly number[]
}

interface ListenerRequest {
  readonly op: string
  readonly id: number
  readonly client: number
  /** The file to close. */
  readonly file?: number
  readonly data: Uint8Array
}

export const pidOf = (client: number) => 10 + client

/** The pixels of each rectangle, row by row, as they are in the memory right now. */
function copyPixels(memory: Uint32Array, { offset, stride, rects }: PixelRead) {
  const rows = rects.flatMap((rect) =>
    Array.from({ length: rect.height }, (_, row) => {
      const start = (offset + (rect.y + row) * stride) / BYTES_PER_PIXEL + rect.x
      return Array.from(memory.subarray(start, start + rect.width))
    }),
  )
  return Uint32Array.from(rows.flat())
}

/**
 * A worker session whose pixel reads the test can hold. Buffers are told apart by their width,
 * so `hold(16)` keeps every commit of a 16-pixel-wide buffer reading until `release(16)`.
 * `page` gets each message as the worker sends it. Without one, every commit shows at once, unless
 * `holdCommits` keeps them on the page until `finishCommits`.
 */
export function createReadGate(page?: (message: WorkerOutMessage) => void) {
  const listener = new MessageChannel()
  const readRects = new MessageChannel()
  const emitted: WorkerOutMessage[] = []
  const inbox = new Map<number, Uint8Array[]>()
  const receivers = new Map<number, number>()
  const sent = new Map<number, Uint8Array[]>()
  const heldWidths = new Set<number>()
  const held: ReadRequest[] = []
  /** The width of each buffer that the worker asked for pixels of. */
  const reads: number[] = []
  const unfinished: number[] = []
  /** The clients' memory that the worker has open. */
  const openFiles = new Set<number>()
  let memory: Uint32Array | null = null
  let isHoldingCommits = false
  let nextFile = 100
  let nextSync = FIRST_SYNC_ID

  function deliver(client: number): void {
    const id = receivers.get(client)
    const data = id === undefined ? undefined : inbox.get(client)?.shift()
    if (!data) return
    receivers.delete(client)
    const handles = [{ id: `memfd-${client}`, readable: true, pipe: false }]
    listener.port1.postMessage({ op: 'reply', id, errno: 0, data, handles })
  }

  listener.port1.onmessage = ({ data: req }: MessageEvent<ListenerRequest>) => {
    if (req.op === 'receive') {
      receivers.set(req.client, req.id)
      deliver(req.client)
      return
    }
    if (req.op === 'send') sent.get(req.client)?.push(req.data.slice())
    if (req.op === 'retainReadFileHandle') openFiles.add(nextFile)
    if (req.op === 'closeReadFileHandle') openFiles.delete(req.file!)
    const count = req.op === 'send' ? req.data.byteLength : undefined
    listener.port1.postMessage({ op: 'reply', id: req.id, errno: 0, count, file: nextFile++ })
  }

  function reply({ id, request }: ReadRequest): void {
    const size = request.rects.reduce((sum, r) => sum + r.width * r.height * BYTES_PER_PIXEL, 0)
    const { buffer } = memory ? copyPixels(memory, request) : new Uint8Array(size)
    readRects.port1.postMessage({ type: 'readRectsReply', id, ok: true, buffer }, [buffer])
  }

  readRects.port1.onmessage = ({ data: read }: MessageEvent<ReadRequest>) => {
    reads.push(read.request.width)
    if (heldWidths.has(read.request.width)) {
      held.push(read)
      return
    }
    reply(read)
  }

  function finishCommits(): void {
    for (const commitId of unfinished.splice(0)) {
      session.handleMessage({ type: WorkerInType.CommitDone, commitId })
    }
  }

  /** Without a page, a popup goes to the corner of its parent. */
  function placePopup({ rules, ...request }: PopupPlacementRequest): void {
    const geometry = { x: 0, y: 0, width: rules.width, height: rules.height }
    session.handleMessage({ type: WorkerInType.PopupPlaced, placement: { ...request, geometry } })
  }

  function showCommit(message: WorkerOutMessage): void {
    if (message.type === WorkerOutType.PopupPlacementRequested) placePopup(message.request)
    if (!('commitId' in message)) return
    unfinished.push(message.commitId)
    if (!isHoldingCommits) queueMicrotask(finishCommits)
  }

  const session = new CompositorWorkerSession((message) => {
    emitted.push(message)
    const show = page ?? showCommit
    show(message)
  })
  session.handleMessage({
    type: WorkerInType.Init,
    webGpuCapable: true,
    listenerPort: listener.port2,
    readRectsPort: readRects.port2,
    output: DEFAULT_OUTPUT_CONFIG,
  })

  async function waitFor(condition: () => boolean, what: string | (() => string)): Promise<void> {
    const deadline = Date.now() + HANG_CAP_MS
    while (!condition()) {
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for ${typeof what === 'string' ? what : what()}`)
      }
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
  }

  function connect(client: number): void {
    inbox.set(client, [])
    sent.set(client, [])
    listener.port1.postMessage({
      op: 'accepted',
      client,
      generation: 1,
      graphicsEligible: true,
      credentials: { pid: pidOf(client), uid: 1000, gid: 1000 },
    })
  }

  /** What the client was sent. The arguments are whole words, so a string is several of them. */
  function events(client: number): ClientEvent[] {
    const bytes = concatWaylandBytes(sent.get(client) ?? [])
    const words = new Uint32Array(bytes.buffer)
    const out: ClientEvent[] = []
    for (let at = 0; at < words.length;) {
      const word = words[at + 1]!
      const end = at + (word >>> 16) / WORD_BYTES
      out.push({
        objectId: words[at]!,
        opcode: word & 0xffff,
        args: Array.from(words.subarray(at + FRAME_HEADER_WORDS, end)),
      })
      at = end
    }
    return out
  }

  /** Sends the requests in one chunk, which the worker handles in one dispatch turn. */
  function push(client: number, requests: readonly Uint8Array[]): void {
    inbox.get(client)!.push(concatWaylandBytes(requests))
    deliver(client)
  }

  /**
   * Sends the requests in one chunk and returns once the worker has handled all of them. `pass`
   * hands it what it waits for meanwhile.
   */
  async function send(
    client: number,
    requests: readonly Uint8Array[],
    pass: () => void = () => {},
  ): Promise<void> {
    const callback = nextSync++
    const sync = encodeWaylandReq(1, InterfaceName.WlDisplay, WlDisplayRequest.Sync, [callback])
    push(client, requests.concat(sync))
    const done = () => {
      pass()
      return events(client).some(
        (e) => e.objectId === callback && e.opcode === WlCallbackEvent.Done,
      )
    }
    await waitFor(done, 'the worker to handle the requests')
  }

  /** Sends requests of which one ends the client, and returns the error it was told. */
  async function fail(
    client: number,
    requests: readonly Uint8Array[],
  ): Promise<{ readonly objectId: number; readonly code: number }> {
    const errors = () =>
      events(client).filter(
        (e) => e.objectId === DISPLAY_OBJECT && e.opcode === WlDisplayEvent.Error,
      )
    push(client, requests)
    await waitFor(() => errors().length > 0, 'a protocol error')
    const [objectId, code] = errors()[0]!.args
    return { objectId: objectId!, code: code! }
  }

  /** Closes the client's socket, and returns once the worker has dropped the client. */
  async function disconnect(client: number): Promise<void> {
    push(client, [])
    const gone = () => emitted.some((m) => m.type === WorkerOutType.ClientDisconnected)
    await waitFor(gone, 'the client to disconnect')
  }

  return {
    session,
    emitted,
    reads,
    openFiles,
    connect,
    disconnect,
    push,
    send,
    fail,
    events,
    waitFor,
    /** Reads this memory for the pixels of every buffer, which are all zero without it. */
    useMemory: (pixels: Uint32Array) => {
      memory = pixels
    },
    hold: (width: number) => heldWidths.add(width),
    reading: (count = 1) => waitFor(() => held.length >= count, `${count} held reads`),
    /** Lets the reads of one width go on, or all of them. */
    release: (width?: number) => {
      if (width === undefined) heldWidths.clear()
      else heldWidths.delete(width)
      const waiting = held.splice(0)
      held.push(...waiting.filter((read) => heldWidths.has(read.request.width)))
      for (const read of waiting) if (!heldWidths.has(read.request.width)) reply(read)
    },
    holdCommits: () => {
      isHoldingCommits = true
    },
    /** The page is done with what it has. It keeps what comes next, if it did before. */
    finishCommits,
    dispose: () => {
      session.dispose()
      listener.port1.close()
      readRects.port1.close()
    },
  }
}

export type ReadGate = ReturnType<typeof createReadGate>

function describeUpdate(update: SurfaceCommitPayload): string {
  return update.unmapped ? `${update.surfaceId} unmapped` : String(update.surfaceId)
}

/** What input for a surface names, as the host knows it from the last commit. */
export function inputTarget(emitted: readonly WorkerOutMessage[], surfaceId: number): InputTarget {
  const commits = emitted.flatMap((message) => {
    if (message.type === WorkerOutType.SurfaceCommit) return [message.payload]
    return message.type === WorkerOutType.SurfaceTreeCommit ? message.updates : []
  })
  const last = commits.findLast((commit) => commit.surfaceId === surfaceId)
  if (!last) throw new Error(`surface ${surfaceId} has not committed`)
  const { connectionGen, surfaceIncarnation } = last
  return { connectionGen, surfaceId, surfaceIncarnation }
}

/** The latest window with that `xdg_toplevel` id, as the page names it to the worker. */
export function toplevelTarget(
  emitted: readonly WorkerOutMessage[],
  toplevelId: number,
): ToplevelTarget {
  const windows = emitted.flatMap((message) =>
    message.type === WorkerOutType.ToplevelRegistered ? [message.registration] : [],
  )
  const last = windows.findLast((registration) => registration.toplevelId === toplevelId)
  if (!last) throw new Error(`toplevel ${toplevelId} has not registered`)
  const { connectionGen, toplevelIncarnation } = last
  return { connectionGen, toplevelId, toplevelIncarnation }
}

/** The surfaces of each commit message, in the order the host receives them. */
export function commitOrder(emitted: readonly WorkerOutMessage[]): string[][] {
  return emitted.flatMap((message) => {
    if (message.type === WorkerOutType.SurfaceCommit) return [[describeUpdate(message.payload)]]
    if (message.type === WorkerOutType.SurfaceTreeCommit)
      return [message.updates.map(describeUpdate)]
    return []
  })
}
