import type { WaylandConnection } from './connection'
import { logicalSurfaceSize, resolveBufferDamage, type BufferGeometry } from './damage'
import {
  LocalListenerClient,
  LocalSocketTransport,
  ReadRectsPortClient,
  type PeerCredentials,
  type ReceivedHandleInfo,
} from './local-port'
import type { CursorUpdateEvent, KeymapSpec, OutputConfig, Rect, SurfaceCommitEvent } from './ports'
import { ObjectIdRange } from './objects'
import { WlDisplayError, WlShmError, WlShmFormat } from './protocol/enums'
import { SelectionPipeBridge } from './selection-pipes'
import { WaylandServer } from './server'
import { BufferKind } from './webgpu'
import { ProtocolError } from './wire'
import {
  PixelFormatName,
  WorkerInType,
  WorkerOutType,
  type PackedDamageRect,
  type PixelFormatNameValue,
  type SurfaceCommitPayload,
  type WorkerInMessage,
  type WorkerOutMessage,
} from './worker-protocol'

// The local listener exposes POSIX credentials only. Never let an exec successor
// claim a socket that may have been connected by the original image.
const FIRST_IMAGE_GENERATION = 1
const BYTES_PER_PIXEL = 4
const MAX_RECV_BYTES = 65_536
const MAX_RECV_FDS = 16
const MAX_CURSOR_LOGICAL_PX = 128

interface TrackedFd {
  readonly transferId: string
  readonly readable: boolean
  readonly pipe: boolean
  readonly shared: boolean
  readFileHandle: number | null
  retainPromise: Promise<number> | null
  closed: boolean
}

interface SurfaceReadState {
  prevGeom: BufferGeometry | null
  carriedDamage: Rect[]
}

interface ActiveCursorState {
  readonly surfaceId: number
  readonly surfaceIncarnation: number
  readonly hotspotX: number
  readonly hotspotY: number
}

export type WorkerEmit = (message: WorkerOutMessage, transfer?: Transferable[]) => void

function surfaceKey(connectionGen: number, surfaceId: number, incarnation: number): string {
  return `${connectionGen}:${surfaceId}:${incarnation}`
}

function toPixelFormatName(format: number): PixelFormatNameValue {
  return format === WlShmFormat.Argb8888 ? PixelFormatName.Argb8888 : PixelFormatName.Xrgb8888
}

function buildPackedRects(rects: readonly Rect[]): PackedDamageRect[] {
  let byteOffset = 0
  return rects.map((rect) => {
    const stride = rect.width * BYTES_PER_PIXEL
    const packed: PackedDamageRect = {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      byteOffset,
      stride,
    }
    byteOffset += stride * rect.height
    return packed
  })
}

function createCommitPayload(
  event: SurfaceCommitEvent,
  fields: Omit<
    SurfaceCommitPayload,
    | 'connectionGen'
    | 'surfaceId'
    | 'surfaceIncarnation'
    | 'commitSeq'
    | 'inputRegion'
    | 'subsurfacesBelow'
    | 'subsurfacesAbove'
    | 'windowGeometry'
    | 'hasFrameCallbacks'
  >,
): SurfaceCommitPayload {
  return {
    connectionGen: event.connectionGen,
    surfaceId: event.surfaceId,
    surfaceIncarnation: event.surfaceIncarnation,
    commitSeq: event.commitSeq,
    inputRegion: event.inputRegion,
    subsurfacesBelow: event.subsurfacesBelow,
    subsurfacesAbove: event.subsurfacesAbove,
    windowGeometry: event.windowGeometry,
    hasFrameCallbacks: event.hasFrameCallbacks,
    ...fields,
  }
}

function isFullFrameRects(rects: readonly Rect[], width: number, height: number): boolean {
  if (rects.length !== 1) return false
  const only = rects[0]!
  return only.x === 0 && only.y === 0 && only.width === width && only.height === height
}

export class CompositorWorkerSession {
  readonly #emit: WorkerEmit
  readonly #fds = new Map<number, TrackedFd>()
  readonly #surfaceStates = new Map<string, SurfaceReadState>()
  readonly #chains = new Map<string, Promise<void>>()
  readonly #groupIds = new Map<string, number>()
  readonly #groupRevisions = new Map<number, number>()
  readonly #activeCursors = new Map<number, ActiveCursorState>()
  readonly #selectionPipes = new SelectionPipeBridge()
  readonly #turnCommits: SurfaceCommitEvent[] = []
  #listener: LocalListenerClient | null = null
  #readRects: ReadRectsPortClient | null = null
  #server: WaylandServer | null = null
  #dispatchTurns: MessageChannel | null = null
  #dispatchScheduled = false
  #nextFdNum = 1
  #nextGroupId = 1
  #disposed = false
  #webGpuCapable = false

  constructor(emit: WorkerEmit) {
    this.#emit = emit
  }

  handleMessage(msg: WorkerInMessage): void {
    if (this.#disposed) return
    switch (msg.type) {
      case WorkerInType.GpuBound:
        this.#server
          ?.getConnection(msg.connectionGen)
          ?.webGpu.acknowledge(msg.bindingKey, msg.resizeGeneration, msg.bindingId)
        this.#runDispatchTurn()
        return
      case WorkerInType.GpuRevoked:
        this.#server
          ?.getConnection(msg.connectionGen)
          ?.webGpu.revokeBinding(msg.bindingKey, msg.reason)
        this.#runDispatchTurn()
        return
      case WorkerInType.GpuPublished:
        this.#server
          ?.getConnection(msg.connectionGen)
          ?.webGpu.published(msg.bindingKey, msg.resizeGeneration, msg.ticket, msg.timestampMs)
        return
      case WorkerInType.Init:
        this.#webGpuCapable = msg.webGpuCapable === true
        this.#init(
          msg.listenerPort,
          msg.readRectsPort,
          msg.output,
          msg.keymapHandle,
          msg.keymapSize,
        )
        return
      case WorkerInType.FrameTick:
        this.#server?.tickFrame(msg.timestampMs)
        return
      case WorkerInType.ConfigureToplevel:
        this.#configureToplevel(
          msg.connectionGen,
          msg.toplevelId,
          msg.width,
          msg.height,
          msg.states,
        )
        return
      case WorkerInType.CloseToplevel:
        this.#closeToplevel(msg.connectionGen, msg.toplevelId)
        return
      case WorkerInType.DismissPopups:
        this.#dismissPopups(msg.connectionGen)
        return
      case WorkerInType.PointerEnter:
        this.#server
          ?.getConnection(msg.connectionGen)
          ?.sendPointerEnter(msg.surfaceId, msg.x, msg.y)
        return
      case WorkerInType.PointerMotion:
        this.#server?.getConnection(msg.connectionGen)?.sendPointerMotion(msg.timeMs, msg.x, msg.y)
        return
      case WorkerInType.PointerButton:
        this.#server
          ?.getConnection(msg.connectionGen)
          ?.sendPointerButton(msg.timeMs, msg.button, msg.state)
        return
      case WorkerInType.PointerAxis:
        this.#server
          ?.getConnection(msg.connectionGen)
          ?.sendPointerAxis(msg.timeMs, msg.axis, msg.value, msg.discrete, msg.source)
        return
      case WorkerInType.PointerLeave:
        this.#server?.getConnection(msg.connectionGen)?.sendPointerLeave(msg.surfaceId)
        return
      case WorkerInType.TouchDown:
        this.#server
          ?.getConnection(msg.connectionGen)
          ?.sendTouchDown(msg.timeMs, msg.surfaceId, msg.touchId, msg.x, msg.y)
        return
      case WorkerInType.TouchMotion:
        this.#server
          ?.getConnection(msg.connectionGen)
          ?.sendTouchMotion(msg.timeMs, msg.touchId, msg.x, msg.y)
        return
      case WorkerInType.TouchUp:
        this.#server?.getConnection(msg.connectionGen)?.sendTouchUp(msg.timeMs, msg.touchId)
        return
      case WorkerInType.TouchCancel:
        this.#server?.getConnection(msg.connectionGen)?.sendTouchCancel()
        return
      case WorkerInType.KeyboardEnter:
        this.#server?.getConnection(msg.connectionGen)?.sendKeyboardEnter(msg.surfaceId, msg.keys)
        this.#server?.notifyKeyboardFocus(msg.connectionGen)
        return
      case WorkerInType.KeyboardModifiers:
        this.#server
          ?.getConnection(msg.connectionGen)
          ?.sendKeyboardModifiers(msg.depressed, msg.latched, msg.locked, msg.group)
        return
      case WorkerInType.KeyboardKey:
        this.#server
          ?.getConnection(msg.connectionGen)
          ?.sendKeyboardKey(msg.timeMs, msg.key, msg.state)
        return
      case WorkerInType.KeyboardLeave:
        this.#server?.getConnection(msg.connectionGen)?.sendKeyboardLeave(msg.surfaceId)
        this.#server?.notifyKeyboardFocus(null)
        return
      case WorkerInType.TextInputCommit:
        this.#server?.getConnection(msg.connectionGen)?.sendTextInputCommit(msg.commit)
        return
      case WorkerInType.SetHostSelection:
        this.#setHostSelection(msg.text)
        return
      case WorkerInType.ReadSelection:
        void this.#readActiveSelection(msg.requestId, msg.mimeType)
        return
      case WorkerInType.CancelSelectionTransfers:
        this.#selectionPipes.cancelAll(this.#listener)
        return
      case WorkerInType.OutputUpdate:
        this.#server?.updateOutput(msg.output)
        return
      case WorkerInType.SurfaceFullRefresh:
        this.#clearSurfaceGeom(msg.connectionGen, msg.surfaceId, msg.surfaceIncarnation)
        return
      case WorkerInType.Dispose:
        this.dispose()
        return
    }
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#selectionPipes.cancelAll(this.#listener)
    this.#server?.dispose()
    this.#server = null
    for (const fdNum of Array.from(this.#fds.keys())) {
      this.#closeFd(fdNum, true)
    }
    this.#surfaceStates.clear()
    this.#chains.clear()
    this.#groupIds.clear()
    this.#groupRevisions.clear()
    this.#activeCursors.clear()
    this.#listener?.close()
    this.#listener = null
    this.#readRects?.close()
    this.#readRects = null
    if (this.#dispatchTurns) {
      this.#dispatchTurns.port1.onmessage = null
      this.#dispatchTurns.port1.close()
      this.#dispatchTurns.port2.close()
      this.#dispatchTurns = null
    }
    this.#dispatchScheduled = false
  }

  #init(
    listenerPort: MessagePort,
    readRectsPort: MessagePort,
    output: OutputConfig,
    keymapHandle?: string | null,
    keymapSize?: number,
  ): void {
    if (this.#server) return
    this.#readRects = new ReadRectsPortClient(readRectsPort)
    const keymap = this.#registerKeymap(keymapHandle, keymapSize)
    this.#server = new WaylandServer({
      output,
      keymap,
      sink: {
        closeFd: (handle) => this.#closeFd(handle),
        onWebGpuBind: (
          connectionGen,
          surfaceId,
          surfaceIncarnation,
          bindingKey,
          resizeGeneration,
        ) => {
          this.#emit({
            type: WorkerOutType.GpuBind,
            connectionGen,
            surfaceId,
            surfaceIncarnation,
            bindingKey,
            resizeGeneration,
          })
          return true
        },
        onWebGpuAbandonTicket: (connectionGen, bindingKey, resizeGeneration, ticket) => {
          this.#emit({
            type: WorkerOutType.GpuAbandon,
            connectionGen,
            bindingKey,
            resizeGeneration,
            ticket,
          })
        },
        onWebGpuUnbind: (connectionGen, bindingKey, resizeGeneration) => {
          this.#emit({ type: WorkerOutType.GpuUnbind, connectionGen, bindingKey, resizeGeneration })
        },
        onSurfaceCommitted: (event) => {
          this.#turnCommits.push(event)
        },
        onToplevelRegistered: (snapshot) => {
          this.#emit({ type: WorkerOutType.ToplevelRegistered, snapshot })
        },
        onToplevelUpdated: (snapshot) => {
          this.#emit({ type: WorkerOutType.ToplevelUpdated, snapshot })
        },
        onToplevelUnmapped: (connectionGen, toplevelId) => {
          this.#emit({ type: WorkerOutType.ToplevelUnmapped, connectionGen, toplevelId })
        },
        onToplevelMoveRequested: (connectionGen, toplevelId, serial) => {
          this.#emit({
            type: WorkerOutType.ToplevelMoveRequested,
            connectionGen,
            toplevelId,
            serial,
          })
        },
        onToplevelResizeRequested: (connectionGen, toplevelId, serial, edges) => {
          this.#emit({
            type: WorkerOutType.ToplevelResizeRequested,
            connectionGen,
            toplevelId,
            serial,
            edges,
          })
        },
        onPopupRegistered: (snapshot) => {
          this.#emit({ type: WorkerOutType.PopupRegistered, snapshot })
        },
        onPopupUnmapped: (connectionGen, popupId) => {
          this.#emit({ type: WorkerOutType.PopupUnmapped, connectionGen, popupId })
        },
        onCursorUpdated: (event) => {
          void this.#handleCursorUpdated(event)
        },
        onSelectionChanged: (event) => {
          this.#emit({ type: WorkerOutType.SelectionChanged, event })
        },
        onHostSelectionReceive: (_connectionGen, _mimeType, fdHandle) => {
          this.#serveHostSelection(fdHandle)
        },
        onTextInputStateChanged: (event) => {
          this.#emit({ type: WorkerOutType.TextInputState, event })
        },
        onClientDisconnected: (connectionGen) => {
          this.#cleanupConnection(connectionGen)
          this.#emit({ type: WorkerOutType.ClientDisconnected, connectionGen })
        },
      },
    })
    this.#dispatchTurns = new MessageChannel()
    this.#dispatchTurns.port1.onmessage = () => {
      this.#dispatchScheduled = false
      this.#runDispatchTurn()
    }
    this.#dispatchTurns.port1.start()
    this.#listener = new LocalListenerClient(listenerPort, (clientId, credentials) => {
      this.#acceptClient(clientId, credentials)
    })
    this.#emit({ type: WorkerOutType.Ready })
  }

  #registerKeymap(handle?: string | null, size?: number): KeymapSpec | null {
    if (!handle || !size || size <= 0) return null
    const fdNum = this.#nextFdNum++
    this.#fds.set(fdNum, {
      transferId: handle,
      readable: true,
      pipe: false,
      shared: true,
      readFileHandle: null,
      retainPromise: null,
      closed: false,
    })
    return { fdHandle: fdNum, size }
  }

  #runDispatchTurn(): void {
    if (this.#disposed || !this.#server) return
    this.#server.dispatchTurn()
    this.#flushTurnCommits()
    if (this.#server.hasPendingMessages()) {
      this.#scheduleDispatch()
    }
  }

  #scheduleDispatch(): void {
    if (this.#disposed || this.#dispatchScheduled || !this.#dispatchTurns) return
    this.#dispatchScheduled = true
    this.#dispatchTurns.port2.postMessage(null)
  }

  #acceptClient(clientId: number, credentials: PeerCredentials): void {
    if (this.#disposed || !this.#listener || !this.#server) return
    const transport = new LocalSocketTransport(
      this.#listener,
      clientId,
      credentials,
      (fd) => this.#fds.get(fd)?.transferId,
    )
    const webGpuEligible = this.#webGpuCapable && credentials.pid > 0
    const conn = this.#server.accept(transport, { webGpuEligible })
    if (webGpuEligible)
      this.#emit({
        type: WorkerOutType.GpuPeer,
        connectionGen: conn.connectionGen,
        pid: credentials.pid,
        generation: FIRST_IMAGE_GENERATION,
      })
    void this.#pumpClient(clientId, conn)
  }

  async #pumpClient(clientId: number, conn: WaylandConnection): Promise<void> {
    while (!this.#disposed && !conn.dead && this.#listener && this.#server) {
      let reply
      try {
        reply = await this.#listener.receive(clientId, MAX_RECV_BYTES, MAX_RECV_FDS)
      } catch {
        break
      }
      if (this.#disposed || conn.dead) break
      if (reply.errno !== 0 || !reply.data || reply.data.byteLength === 0) {
        this.#releaseRawHandles(reply.handles)
        break
      }
      if (reply.truncated) {
        this.#releaseRawHandles(reply.handles)
        conn.failProtocol(
          new ProtocolError(
            ObjectIdRange.DisplayId,
            WlDisplayError.NoMemory,
            'control message truncated',
          ),
        )
        break
      }
      const fdNums = this.#registerHandles(reply.handles)
      conn.feed(reply.data, fdNums)
      this.#runDispatchTurn()
    }
    if (!conn.dead) conn.dispose()
  }

  #registerHandles(handles?: readonly ReceivedHandleInfo[]): number[] {
    if (!handles || handles.length === 0) return []
    const out: number[] = []
    for (const handle of handles) {
      const fdNum = this.#nextFdNum++
      this.#fds.set(fdNum, {
        transferId: handle.id,
        readable: handle.readable,
        pipe: handle.pipe,
        shared: false,
        readFileHandle: null,
        retainPromise: null,
        closed: false,
      })
      out.push(fdNum)
    }
    return out
  }

  #registerSingleTransfer(transferId: string, pipe: boolean): number {
    const fdNum = this.#nextFdNum++
    this.#fds.set(fdNum, {
      transferId,
      readable: false,
      pipe,
      shared: false,
      readFileHandle: null,
      retainPromise: null,
      closed: false,
    })
    return fdNum
  }

  #releaseRawHandles(handles?: readonly ReceivedHandleInfo[]): void {
    if (!handles || !this.#listener) return
    for (const handle of handles) {
      void this.#listener.releaseTransfer(handle.id).catch(() => {})
    }
  }

  #closeFd(fdNum: number, forceShared = false): void {
    const entry = this.#fds.get(fdNum)
    if (!entry || entry.closed) return
    if (entry.shared && !forceShared) return
    entry.closed = true
    this.#fds.delete(fdNum)
    const listener = this.#listener
    if (!listener) return
    if (entry.readFileHandle !== null) {
      void listener.closeReadFileHandle(entry.readFileHandle).catch(() => {})
    } else if (entry.retainPromise) {
      void entry.retainPromise.then(
        (file) => listener.closeReadFileHandle(file).catch(() => {}),
        () => {},
      )
    }
    void listener.releaseTransfer(entry.transferId).catch(() => {})
  }

  #flushTurnCommits(): void {
    if (this.#turnCommits.length === 0) return
    const batch = this.#turnCommits.splice(0, this.#turnCommits.length)
    const consumed = new Set<number>()
    for (let i = 0; i < batch.length; i++) {
      if (consumed.has(i)) continue
      const root = batch[i]!
      if (this.#tryEmitCursorCommit(root)) continue
      const childIndices = this.#collectTreeChildren(batch, root, i + 1, consumed)
      if (childIndices.length === 0) {
        this.#enqueueCommitGroup(root, [root])
        continue
      }
      const groupEvents = [root]
      for (const idx of childIndices) {
        consumed.add(idx)
        groupEvents.push(batch[idx]!)
      }
      this.#enqueueCommitGroup(root, groupEvents)
    }
  }

  #tryEmitCursorCommit(event: SurfaceCommitEvent): boolean {
    const active = this.#activeCursors.get(event.connectionGen)
    if (
      !active ||
      active.surfaceId !== event.surfaceId ||
      active.surfaceIncarnation !== event.surfaceIncarnation
    ) {
      return false
    }
    void this.#emitCursorSurfacePixels(event.connectionGen, active)
    return true
  }

  async #handleCursorUpdated(event: CursorUpdateEvent): Promise<void> {
    if (event.surfaceId === null || event.surfaceIncarnation === null) {
      this.#activeCursors.delete(event.connectionGen)
      this.#emit({
        type: WorkerOutType.CursorUpdated,
        cursor: {
          connectionGen: event.connectionGen,
          hidden: true,
          hotspotX: 0,
          hotspotY: 0,
          width: 0,
          height: 0,
          scale: 1,
          format: PixelFormatName.Argb8888,
          pixels: null,
        },
      })
      return
    }
    const active: ActiveCursorState = {
      surfaceId: event.surfaceId,
      surfaceIncarnation: event.surfaceIncarnation,
      hotspotX: event.hotspotX,
      hotspotY: event.hotspotY,
    }
    this.#activeCursors.set(event.connectionGen, active)
    await this.#emitCursorSurfacePixels(event.connectionGen, active)
  }

  async #emitCursorSurfacePixels(connectionGen: number, cursor: ActiveCursorState): Promise<void> {
    const conn = this.#server?.getConnection(connectionGen)
    if (!conn || conn.dead) return
    const surface = conn.surfaces.get(cursor.surfaceId)
    const buf = surface?.committedBuffer
    if (!surface || buf?.kind !== BufferKind.Shm || buf.destroyed) return
    const scale = surface.committedScale > 0 ? surface.committedScale : 1
    if (buf.width / scale > MAX_CURSOR_LOGICAL_PX || buf.height / scale > MAX_CURSOR_LOGICAL_PX) {
      conn.releaseCommittedSurfaceBuffer(surface.id, buf.id)
      this.#emit({
        type: WorkerOutType.CursorUpdated,
        cursor: {
          connectionGen,
          hidden: false,
          hotspotX: cursor.hotspotX,
          hotspotY: cursor.hotspotY,
          width: buf.width,
          height: buf.height,
          scale,
          format: toPixelFormatName(buf.format),
          pixels: null,
        },
      })
      return
    }
    const pin = conn.retainShmBuffer(buf.id)
    if (!pin) return
    try {
      const readHandle = await this.#ensureReadFileHandle(buf.pool.fdHandle)
      if (!this.#readRects || this.#disposed || conn.dead) return
      const pixels = await this.#readRects.readRects({
        handle: readHandle,
        offset: buf.offset,
        width: buf.width,
        height: buf.height,
        stride: buf.stride,
        bytesPerPixel: BYTES_PER_PIXEL,
        rects: [{ x: 0, y: 0, width: buf.width, height: buf.height }],
      })
      if (this.#disposed || conn.dead) return
      this.#emit(
        {
          type: WorkerOutType.CursorUpdated,
          cursor: {
            connectionGen,
            hidden: false,
            hotspotX: cursor.hotspotX,
            hotspotY: cursor.hotspotY,
            width: buf.width,
            height: buf.height,
            scale: surface.committedScale,
            format: toPixelFormatName(buf.format),
            pixels,
          },
        },
        [pixels],
      )
    } catch {
      // Invalid cursor backing falls back to native browser cursor.
    } finally {
      conn.releaseShmBuffer(pin)
      conn.releaseCommittedSurfaceBuffer(surface.id, buf.id)
    }
  }

  #setHostSelection(text: string | null): void {
    const mimes = this.#selectionPipes.setHostClipboardText(text)
    this.#server?.setHostSelection(mimes)
  }

  #serveHostSelection(fdHandle: number): void {
    const entry = this.#fds.get(fdHandle)
    if (!entry || entry.closed || !this.#listener) {
      this.#closeFd(fdHandle)
      return
    }
    void this.#selectionPipes.writeHostClipboardToPipe(this.#listener, entry.transferId, () => {
      this.#closeFd(fdHandle)
    })
  }

  async #readActiveSelection(requestId: number, mimeType: string): Promise<void> {
    const selection = this.#server?.activeSelection
    if (!this.#listener || !selection || selection.kind !== 'client') {
      this.#emit({
        type: WorkerOutType.SelectionReadResult,
        requestId,
        ok: false,
        error: 'No active Wayland client selection',
      })
      return
    }
    const owner = this.#server?.getConnection(selection.connectionGen)
    if (!owner || owner.dead || selection.source.destroyed) {
      this.#emit({
        type: WorkerOutType.SelectionReadResult,
        requestId,
        ok: false,
        error: 'Selection owner disconnected',
      })
      return
    }
    const chosenMime = selection.mimeTypes.includes(mimeType)
      ? mimeType
      : (selection.mimeTypes.find((m) => m.startsWith('text/plain')) ?? selection.mimeTypes[0])
    if (!chosenMime) {
      this.#emit({
        type: WorkerOutType.SelectionReadResult,
        requestId,
        ok: false,
        error: 'Selection has no text MIME type',
      })
      return
    }
    const result = await this.#selectionPipes.readSelectionFromPipe(
      this.#listener,
      (writeTransferId) => {
        const writeFd = this.#registerSingleTransfer(writeTransferId, true)
        owner.forwardDataSourceSend(selection.source, chosenMime, writeFd)
      },
    )
    if (this.#disposed) return
    if (result.ok) {
      this.#emit({
        type: WorkerOutType.SelectionReadResult,
        requestId,
        ok: true,
        text: result.text,
      })
      return
    }
    this.#emit({
      type: WorkerOutType.SelectionReadResult,
      requestId,
      ok: false,
      error: result.error,
    })
  }

  #collectTreeChildren(
    batch: readonly SurfaceCommitEvent[],
    root: SurfaceCommitEvent,
    startIndex: number,
    consumed: ReadonlySet<number>,
  ): number[] {
    const children = root.subsurfacesBelow.concat(root.subsurfacesAbove)
    if (children.length === 0) return []
    const syncIds = new Set<number>()
    for (const child of children) {
      if (child.synchronized) syncIds.add(child.surfaceId)
    }
    if (syncIds.size === 0) return []
    const indices: number[] = []
    for (let j = startIndex; j < batch.length; j++) {
      if (consumed.has(j)) continue
      const candidate = batch[j]!
      if (candidate.connectionGen === root.connectionGen && syncIds.has(candidate.surfaceId)) {
        indices.push(j)
      }
    }
    return indices
  }

  #enqueueCommitGroup(root: SurfaceCommitEvent, events: readonly SurfaceCommitEvent[]): void {
    const conn = this.#server?.getConnection(root.connectionGen)
    if (!conn || conn.dead) return
    const pinned = events.map((event) => {
      const shouldRead = Boolean(event.buffer && event.bufferNeedsRead)
      return shouldRead ? (conn.retainShmBuffer(event.buffer!.bufferId) ?? null) : null
    })
    const key = surfaceKey(root.connectionGen, root.surfaceId, root.surfaceIncarnation)
    const prev = this.#chains.get(key) ?? Promise.resolve()
    const next = prev
      .then(() => this.#processCommitGroup(conn, root, events, pinned))
      .catch(() => {})
    this.#chains.set(key, next)
  }

  async #processCommitGroup(
    conn: WaylandConnection,
    root: SurfaceCommitEvent,
    events: readonly SurfaceCommitEvent[],
    pinned: readonly (ReturnType<WaylandConnection['retainShmBuffer']> | null)[],
  ): Promise<void> {
    try {
      if (this.#disposed || conn.dead) return
      const payloads: SurfaceCommitPayload[] = []
      const transfers: Transferable[] = []
      for (let i = 0; i < events.length; i++) {
        const payload = await this.#readSurfaceCommit(conn, events[i]!)
        if (!payload) return
        payloads.push(payload)
        if (payload.pixels) transfers.push(payload.pixels)
      }
      if (this.#disposed || conn.dead) return
      if (payloads.length === 1) {
        this.#emit({ type: WorkerOutType.SurfaceCommit, payload: payloads[0]! }, transfers)
        return
      }
      const groupKey = surfaceKey(root.connectionGen, root.surfaceId, root.surfaceIncarnation)
      const group = this.#ensureGroupId(groupKey)
      const revision = (this.#groupRevisions.get(group) ?? 0) + 1
      this.#groupRevisions.set(group, revision)
      this.#emit(
        { type: WorkerOutType.SurfaceTreeCommit, group, revision, updates: payloads },
        transfers,
      )
    } finally {
      for (let i = 0; i < events.length; i++) {
        const pin = pinned[i]
        if (!pin) continue
        conn.releaseShmBuffer(pin)
        const buf = events[i]!.buffer
        if (buf) conn.releaseCommittedSurfaceBuffer(events[i]!.surfaceId, buf.bufferId)
      }
    }
  }

  async #readSurfaceCommit(
    conn: WaylandConnection,
    event: SurfaceCommitEvent,
  ): Promise<SurfaceCommitPayload | null> {
    const key = surfaceKey(event.connectionGen, event.surfaceId, event.surfaceIncarnation)
    if (event.webGpuBuffer) {
      this.#surfaceStates.delete(key)
      const { width, height } = event.webGpuBuffer
      const logical = logicalSurfaceSize({
        width,
        height,
        scale: event.bufferScale,
        transform: event.bufferTransform,
        viewport: event.viewport,
      })
      return createCommitPayload(event, {
        gpu: event.bufferChanged ? event.webGpuBuffer : undefined,
        logicalWidth: logical.width,
        logicalHeight: logical.height,
        bufferWidth: width,
        bufferHeight: height,
        format: PixelFormatName.Xrgb8888,
        pixels: null,
        packedRects: [],
        fullFrame: false,
        unmapped: false,
      })
    }
    if (!event.buffer) {
      this.#surfaceStates.delete(key)
      return createCommitPayload(event, {
        logicalWidth: 0,
        logicalHeight: 0,
        bufferWidth: 0,
        bufferHeight: 0,
        format: PixelFormatName.Xrgb8888,
        pixels: null,
        packedRects: [],
        fullFrame: false,
        unmapped: true,
      })
    }

    const buf = event.buffer
    const nextGeom: BufferGeometry = {
      width: buf.width,
      height: buf.height,
      scale: event.bufferScale,
      transform: event.bufferTransform,
      viewport: event.viewport,
    }
    const logical = logicalSurfaceSize(nextGeom)
    const format = toPixelFormatName(buf.format)
    const state = this.#ensureSurfaceState(key)
    const rects = event.bufferNeedsRead
      ? resolveBufferDamage(
          state.prevGeom,
          nextGeom,
          event.surfaceDamage,
          event.bufferDamage,
          state.carriedDamage,
        )
      : []
    if (rects.length === 0) {
      return createCommitPayload(event, {
        logicalWidth: logical.width,
        logicalHeight: logical.height,
        bufferWidth: buf.width,
        bufferHeight: buf.height,
        format,
        pixels: null,
        packedRects: [],
        fullFrame: false,
        unmapped: false,
      })
    }

    try {
      const readHandle = await this.#ensureReadFileHandle(buf.fdHandle)
      if (!this.#readRects || this.#disposed || conn.dead) return null
      const pixels = await this.#readRects.readRects({
        handle: readHandle,
        offset: buf.offset,
        width: buf.width,
        height: buf.height,
        stride: buf.stride,
        bytesPerPixel: BYTES_PER_PIXEL,
        rects,
      })
      state.prevGeom = nextGeom
      state.carriedDamage = []
      return createCommitPayload(event, {
        logicalWidth: logical.width,
        logicalHeight: logical.height,
        bufferWidth: buf.width,
        bufferHeight: buf.height,
        format,
        pixels,
        packedRects: buildPackedRects(rects),
        fullFrame: isFullFrameRects(rects, buf.width, buf.height),
        unmapped: false,
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      conn.failProtocol(new ProtocolError(buf.bufferId, WlShmError.InvalidFd, detail))
      return null
    }
  }

  async #ensureReadFileHandle(fdNum: number): Promise<number> {
    const entry = this.#fds.get(fdNum)
    if (!entry || entry.closed || !entry.readable || entry.pipe) {
      throw new Error('wl_shm pool fd is not a readable regular file')
    }
    if (entry.readFileHandle !== null) return entry.readFileHandle
    if (!entry.retainPromise) {
      const listener = this.#listener
      if (!listener) throw new Error('local listener closed')
      entry.retainPromise = listener.retainReadFileHandle(entry.transferId).then((file) => {
        if (entry.closed) {
          void listener.closeReadFileHandle(file).catch(() => {})
          throw new Error('wl_shm pool fd closed during retain')
        }
        entry.readFileHandle = file
        return file
      })
    }
    return entry.retainPromise
  }

  #configureToplevel(
    connectionGen: number,
    toplevelId: number,
    width: number,
    height: number,
    states: readonly number[],
  ): void {
    const conn = this.#server?.getConnection(connectionGen)
    const toplevel = conn?.getToplevel(toplevelId)
    if (!conn || !toplevel || toplevel.destroyed) return
    conn.sendToplevelConfigure(toplevel, width, height, states)
  }

  #closeToplevel(connectionGen: number, toplevelId: number): void {
    const conn = this.#server?.getConnection(connectionGen)
    const toplevel = conn?.getToplevel(toplevelId)
    if (!conn || !toplevel || toplevel.destroyed) return
    conn.sendToplevelClose(toplevel)
  }

  #dismissPopups(connectionGen?: number): void {
    this.#server?.dismissPopups(connectionGen)
  }

  #clearSurfaceGeom(connectionGen: number, surfaceId: number, incarnation: number): void {
    const state = this.#surfaceStates.get(surfaceKey(connectionGen, surfaceId, incarnation))
    if (state) state.prevGeom = null
  }

  #ensureSurfaceState(key: string): SurfaceReadState {
    let state = this.#surfaceStates.get(key)
    if (!state) {
      state = { prevGeom: null, carriedDamage: [] }
      this.#surfaceStates.set(key, state)
    }
    return state
  }

  #ensureGroupId(key: string): number {
    let id = this.#groupIds.get(key)
    if (id === undefined) {
      id = this.#nextGroupId++
      this.#groupIds.set(key, id)
    }
    return id
  }

  #cleanupConnection(connectionGen: number): void {
    this.#activeCursors.delete(connectionGen)
    const prefix = `${connectionGen}:`
    for (const key of Array.from(this.#surfaceStates.keys())) {
      if (key.startsWith(prefix)) this.#surfaceStates.delete(key)
    }
    for (const key of Array.from(this.#chains.keys())) {
      if (key.startsWith(prefix)) this.#chains.delete(key)
    }
    for (const [key, group] of Array.from(this.#groupIds.entries())) {
      if (!key.startsWith(prefix)) continue
      this.#groupIds.delete(key)
      this.#groupRevisions.delete(group)
    }
  }
}
