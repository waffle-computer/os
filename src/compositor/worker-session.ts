import type { WaylandConnection } from './connection'
import { endHold, endReplacedHolds } from './content-updates'
import { logicalSurfaceSize, resolveBufferDamage, type BufferGeometry } from './damage'
import {
  LocalListenerClient,
  LocalSocketTransport,
  ReadRectsPortClient,
  type AcceptedSocket,
  type ReceivedHandleInfo,
} from './local-port'
import {
  NO_LINK,
  type CommittedBufferSnapshot,
  type CursorUpdateEvent,
  type Rect,
  type SurfaceCommitEvent,
} from './ports'
import { CommitQueue, commitKey } from './commit-queue'
import { ObjectIdRange } from './objects'
import { WlDisplayError, WlShmError, WlShmFormat } from './protocol/enums'
import { SelectionPipeBridge } from './clipboard/selection-pipes'
import { WaylandServer } from './server'
import { NORMAL_SCALE, StationaryWorker } from './tree/stationary-worker'
import { surfaceKey, SurfaceTurns } from './surface-turns'
import type { ShmBuffer } from './shm'
import { HoldStage, type BufferHold } from './surface'
import { ProtocolError } from './wire'
import type { XdgToplevelState } from './xdg'
import {
  PixelFormatName,
  WorkerInType,
  WorkerOutType,
  type CursorImagePayload,
  type HitTarget,
  type InputTarget,
  type PackedDamageRect,
  type PixelFormatNameValue,
  type SurfaceCommitPayload,
  type ToplevelTarget,
  type WorkerInMessage,
  type WorkerOutMessage,
} from './worker-protocol'

const BYTES_PER_PIXEL = 4
const MAX_RECV_BYTES = 65_536
const MAX_RECV_FDS = 16
const MAX_CURSOR_LOGICAL_PX = 128

interface TrackedFd {
  readonly transferId: string
  readonly readable: boolean
  readonly pipe: boolean
  readFileHandle: number | null
  retainPromise: Promise<number> | null
  closed: boolean
}

interface SurfaceReadState {
  /** What the page has of the surface, `null` when it needs every pixel. */
  prevGeom: BufferGeometry | null
}

interface ActiveCursorState {
  readonly surfaceId: number
  readonly surfaceIncarnation: number
  readonly hotspotX: number
  readonly hotspotY: number
}

export type WorkerEmit = (message: WorkerOutMessage, transfer?: Transferable[]) => void

/** A client has one cursor, so its images and hides share one turn whatever surface draws them. */
function cursorTurnKey(connectionGen: number): string {
  return `${connectionGen}:cursor`
}

/** A binding is named by its key alone once its surface is gone. */
function bindingTurnKey(connectionGen: number, bindingKey: number): string {
  return `${connectionGen}:binding:${bindingKey}`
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
    | 'answers'
    | 'popupGeometry'
    | 'hasFrameCallbacks'
    | 'frameMissing'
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
    answers: event.answers,
    popupGeometry: event.popupGeometry,
    hasFrameCallbacks: event.hasFrameCallbacks,
    frameMissing: event.frameMissing,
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
  readonly #turns = new SurfaceTurns()
  readonly #commits = new CommitQueue({
    read: (conn, commitId, events) => this.#readCommit(conn, commitId, events),
    drop: (conn, event) => this.#dropCommit(conn, event),
  })
  readonly #groupIds = new Map<string, number>()
  readonly #activeCursors = new Map<number, ActiveCursorState>()
  /**
   * The pixels of the frames that a cursor was read from. The client has those buffers back, but
   * may show the same frame again.
   */
  readonly #cursorPixels = new WeakMap<BufferHold, ArrayBuffer>()
  readonly #selectionPipes = new SelectionPipeBridge()
  #listener: LocalListenerClient | null = null
  #readRects: ReadRectsPortClient | null = null
  #server: WaylandServer | null = null
  #stationary: StationaryWorker | null = null
  #dispatchTurns: MessageChannel | null = null
  #dispatchScheduled = false
  #nextFdNum = 1
  #nextGroupId = 1
  #disposed = false
  #inputEnabled = true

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
        this.#init(msg)
        return
      case WorkerInType.InputEnabled:
        this.#inputEnabled = msg.enabled
        if (msg.enabled) {
          this.#emit({ type: WorkerOutType.InputResumed })
          return
        }
        this.#server?.endPointerInput(msg.timeMs)
        this.#selectionPipes.cancelAll(this.#listener)
        return
      case WorkerInType.FrameTick:
        this.#server?.tickFrame(msg.timestampMs)
        return
      case WorkerInType.ConfigureToplevel:
        this.#withToplevel(msg, (conn, toplevel) =>
          conn.requestToplevelConfigure(toplevel, msg.configure),
        )
        return
      case WorkerInType.CloseToplevel:
        this.#withToplevel(msg, (conn, toplevel) => conn.sendToplevelClose(toplevel))
        return
      case WorkerInType.PopupPlaced:
        this.#server?.getConnection(msg.placement.connectionGen)?.popupPlaced(msg.placement)
        return
      case WorkerInType.DismissPopups:
        this.#inputTarget(msg)?.dismissGrabbedPopups(msg.surfaceId)
        return
      case WorkerInType.PointerEnter:
        this.#inputTarget(msg)?.sendPointerEnter(msg.surfaceId, msg.x, msg.y)
        return
      case WorkerInType.PointerMotion:
        this.#inputTarget(msg)?.sendPointerMotion(msg.timeMs, msg.x, msg.y, msg.relative)
        return
      case WorkerInType.PointerButton:
        this.#inputTarget(msg)?.sendPointerButton(msg.timeMs, msg.button, msg.state, msg.pressId)
        return
      case WorkerInType.PointerAxis:
        this.#inputTarget(msg)?.sendPointerAxis(
          msg.timeMs,
          msg.axis,
          msg.value,
          msg.discrete,
          msg.source,
        )
        return
      case WorkerInType.PointerLeave:
        this.#server?.getConnection(msg.connectionGen)?.sendPointerLeave(msg.surfaceId)
        return
      case WorkerInType.PointerLockOutcome:
        this.#server
          ?.getConnection(msg.connectionGen)
          ?.pointerConstraints.lockOutcome(msg.token, msg.outcome)
        return
      case WorkerInType.PointerLockEscape:
        this.#server?.getConnection(msg.connectionGen)?.pointerConstraints.escapePressed()
        return
      case WorkerInType.TouchDown:
        this.#inputTarget(msg)?.sendTouchDown(
          msg.timeMs,
          msg.surfaceId,
          msg.touchId,
          msg.x,
          msg.y,
          msg.pressId,
        )
        return
      case WorkerInType.TouchMotion:
        this.#inputTarget(msg)?.sendTouchMotion(msg.timeMs, msg.touchId, msg.x, msg.y)
        return
      case WorkerInType.TouchUp:
        this.#server?.getConnection(msg.connectionGen)?.sendTouchUp(msg.timeMs, msg.touchId)
        return
      case WorkerInType.TouchCancel: {
        const cancelled =
          this.#server?.getConnection(msg.connectionGen)?.cancelTouches(msg.touchIds) ?? false
        this.#emit({
          type: WorkerOutType.TouchCancelSettled,
          connectionGen: msg.connectionGen,
          token: msg.token,
          cancelled,
        })
        return
      }
      case WorkerInType.Keymap:
        this.#server?.setKeymap({ fdHandle: this.#registerKeymap(msg.handle), size: msg.size })
        return
      case WorkerInType.KeyboardEnter:
        this.#enterKeyboard(msg)
        return
      case WorkerInType.KeyboardModifiers:
        this.#inputTarget(msg)?.sendKeyboardModifiers(
          msg.depressed,
          msg.latched,
          msg.locked,
          msg.group,
        )
        return
      case WorkerInType.KeyboardKey:
        this.#inputTarget(msg)?.sendKeyboardKey(msg.timeMs, msg.key, msg.state)
        return
      case WorkerInType.KeyboardLeave:
        this.#server?.getConnection(msg.connectionGen)?.sendKeyboardLeave(msg.surfaceId)
        return
      case WorkerInType.TextInputCommit:
        this.#inputTarget(msg)?.sendTextInputCommit(msg.commit, msg.focusGen)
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
        if (
          this.#stationary &&
          msg.output.scale !== undefined &&
          msg.output.scale !== NORMAL_SCALE
        ) {
          this.#emit({
            type: WorkerOutType.Error,
            message: 'Stationary session requires unit scale',
          })
          this.dispose()
          return
        }
        this.#server?.updateOutput(msg.output)
        return
      case WorkerInType.PageVisibility:
        this.#commits.setPageHidden(msg.isHidden)
        return
      case WorkerInType.SurfaceFullRefresh:
        this.#clearSurfaceGeom(msg.connectionGen, msg.surfaceId, msg.surfaceIncarnation)
        return
      case WorkerInType.CommitDone:
        this.#stationary?.done(msg.commitId)
        this.#commits.done(msg.commitId)
        return
      case WorkerInType.Dispose:
        this.dispose()
        return
    }
  }

  /**
   * The client of the surface the page addressed, if the surface is still there. The page can name
   * one that has just been destroyed, and its id may belong to a new one by now. An event with a
   * dead object id ends a libwayland client.
   */
  #inputTarget(target: InputTarget | HitTarget): WaylandConnection | undefined {
    const conn = this.#server?.getConnection(target.connectionGen)
    if (!conn || conn.dead) return
    const surface = conn.surfaces.get(target.surfaceId)
    if (surface?.incarnation !== target.surfaceIncarnation) return
    if (!('rootIncarnation' in target)) return conn
    let root = surface
    let newestLink = NO_LINK
    while (root.subsurface) {
      newestLink = Math.max(newestLink, root.subsurface.link)
      root = root.subsurface.parent
    }
    if (root.incarnation !== target.rootIncarnation || newestLink !== target.newestLink) return
    return conn
  }

  #windowPress(connectionGen: number, toplevelId: number, serial: number) {
    const conn = this.#server?.getConnection(connectionGen)
    const pressId = conn?.focus.validInputSerials.get(serial)
    if (pressId === undefined) return
    return { connectionGen, toplevelId, pressId }
  }

  /** Acts on a window, unless it is gone. Its id may belong to a new one by now. */
  #withToplevel(
    target: ToplevelTarget,
    act: (conn: WaylandConnection, toplevel: XdgToplevelState) => void,
  ): void {
    const conn = this.#server?.getConnection(target.connectionGen)
    const toplevel = conn?.getToplevel(target.toplevelId)
    if (!conn || !toplevel || toplevel.destroyed) return
    if (toplevel.incarnation === target.toplevelIncarnation) act(conn, toplevel)
  }

  /** The protocol wants a client to have the selection by the time its keyboard enters. */
  #enterKeyboard(msg: Extract<WorkerInMessage, { type: typeof WorkerInType.KeyboardEnter }>): void {
    const conn = this.#inputTarget(msg)
    if (!conn) return
    this.#server?.notifyKeyboardFocus(msg.connectionGen)
    conn.sendKeyboardEnter(msg.surfaceId, msg.keys, msg.modifiers, msg.focusGen)
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#selectionPipes.cancelAll(this.#listener)
    this.#server?.dispose()
    this.#server = null
    for (const fdNum of Array.from(this.#fds.keys())) {
      this.#closeFd(fdNum)
    }
    this.#surfaceStates.clear()
    this.#groupIds.clear()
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

  #init({
    listenerPort,
    readRectsPort,
    output,
    webGpuCapable,
    stationary,
    accepted,
  }: Extract<WorkerInMessage, { type: typeof WorkerInType.Init }>): void {
    if (this.#server) return
    if (stationary && (webGpuCapable !== false || output.scale !== NORMAL_SCALE)) {
      listenerPort.close()
      readRectsPort.close()
      this.#emit({
        type: WorkerOutType.Error,
        message: 'Stationary session requires disabled graphics and unit scale',
      })
      this.dispose()
      return
    }
    if (stationary) this.#stationary = new StationaryWorker(this.#emit)
    this.#readRects = new ReadRectsPortClient(readRectsPort)
    this.#server = new WaylandServer({
      webGpuCapable,
      output,
      sink: {
        closeFd: (handle) => this.#closeFd(handle),
        onWebGpuBind: (target) => {
          const { connectionGen, surfaceId, surfaceIncarnation, bindingKey } = target
          this.#emitInTurn(
            connectionGen,
            [
              surfaceKey(connectionGen, surfaceId, surfaceIncarnation),
              bindingTurnKey(connectionGen, bindingKey),
            ],
            { type: WorkerOutType.GpuBind, ...target },
          )
        },
        onWebGpuAbandonTicket: (connectionGen, bindingKey, resizeGeneration, ticket) => {
          this.#emitInTurn(connectionGen, [bindingTurnKey(connectionGen, bindingKey)], {
            type: WorkerOutType.GpuAbandon,
            connectionGen,
            bindingKey,
            resizeGeneration,
            ticket,
          })
        },
        onWebGpuUnbind: (connectionGen, bindingKey, resizeGeneration) => {
          this.#emitInTurn(connectionGen, [bindingTurnKey(connectionGen, bindingKey)], {
            type: WorkerOutType.GpuUnbind,
            connectionGen,
            bindingKey,
            resizeGeneration,
          })
        },
        onSurfaceCommitted: (events) => this.#handleSurfaceCommitted(events),
        onSubsurfaceRemoved: (connectionGen, subsurface) => {
          this.#emit({ type: WorkerOutType.SubsurfaceRemoved, connectionGen, subsurface })
        },
        onSurfaceRetired: (connectionGen, surfaceId, incarnation) => {
          this.#handleSurfaceRetired(connectionGen, surfaceId, incarnation)
        },
        onToplevelRegistered: (registration) => {
          this.#stationary?.register(registration)
          this.#emit({ type: WorkerOutType.ToplevelRegistered, registration })
        },
        onToplevelUpdated: (snapshot) => {
          this.#stationary?.window(snapshot)
          this.#emit({ type: WorkerOutType.ToplevelUpdated, snapshot })
        },
        onToplevelStateRequested: (connectionGen, toplevelId, state, value) => {
          this.#stationary?.reject('a window state request')
          this.#emit({
            type: WorkerOutType.ToplevelStateRequested,
            connectionGen,
            toplevelId,
            state,
            value,
          })
        },
        onToplevelUnmapped: (connectionGen, toplevelId) => {
          this.#emit({ type: WorkerOutType.ToplevelUnmapped, connectionGen, toplevelId })
        },
        onToplevelMoveRequested: (connectionGen, toplevelId, serial) => {
          this.#stationary?.reject('a move request')
          const press = this.#windowPress(connectionGen, toplevelId, serial)
          if (press) this.#emit({ type: WorkerOutType.ToplevelMoveRequested, ...press })
        },
        onToplevelResizeRequested: (connectionGen, toplevelId, serial, edges) => {
          this.#stationary?.reject('a resize request')
          const press = this.#windowPress(connectionGen, toplevelId, serial)
          if (press) this.#emit({ type: WorkerOutType.ToplevelResizeRequested, ...press, edges })
        },
        onPopupRegistered: (snapshot) => {
          this.#stationary?.reject('a popup')
          this.#emit({ type: WorkerOutType.PopupRegistered, snapshot })
        },
        onPopupPlacementRequested: (request, windowKey) => {
          const ask = () => this.#emit({ type: WorkerOutType.PopupPlacementRequested, request })
          this.#commits.after(windowKey, ask)
        },
        onPopupUnmapped: (connectionGen, popupId) => {
          this.#emit({ type: WorkerOutType.PopupUnmapped, connectionGen, popupId })
        },
        onCursorUpdated: (event) => {
          this.#stationary?.reject('a cursor')
          this.#handleCursorUpdated(event)
        },
        onSelectionChanged: (event) => {
          this.#emit({ type: WorkerOutType.SelectionChanged, event })
        },
        onHostSelectionReceive: (_connectionGen, _mimeType, fdHandle) => {
          this.#serveHostSelection(fdHandle)
        },
        onTextInputStateChanged: (event) => {
          const conn = this.#server?.getConnection(event.connectionGen)
          const surfaceIncarnation =
            event.surfaceId === null
              ? null
              : (conn?.surfaces.get(event.surfaceId)?.incarnation ??
                conn?.keyboardSurfaceIncarnation ??
                null)
          this.#emit({
            type: WorkerOutType.TextInputState,
            event,
            surfaceIncarnation,
            focusGen: conn?.keyboardFocusGen ?? 0,
          })
        },
        onPointerLockRequested: (target) => {
          this.#emit({ type: WorkerOutType.PointerLockRequest, ...target })
        },
        onPointerLockCancelled: (connectionGen, token) => {
          this.#emit({ type: WorkerOutType.PointerLockCancel, connectionGen, token })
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
    this.#listener = new LocalListenerClient(listenerPort, (socket) => this.#acceptClient(socket))
    this.#emit({ type: WorkerOutType.Ready })
    if (accepted) {
      for (const socket of accepted) {
        if (this.#disposed) break
        this.#acceptClient(socket)
      }
    }
  }

  #registerKeymap(transferId: string): number {
    const fdNum = this.#nextFdNum++
    this.#fds.set(fdNum, {
      transferId,
      readable: true,
      pipe: false,
      readFileHandle: null,
      retainPromise: null,
      closed: false,
    })
    return fdNum
  }

  #runDispatchTurn(): void {
    if (this.#disposed || !this.#server) return
    this.#server.dispatchTurn()
    if (this.#server.hasPendingMessages()) {
      this.#scheduleDispatch()
    }
  }

  #scheduleDispatch(): void {
    if (this.#disposed || this.#dispatchScheduled || !this.#dispatchTurns) return
    this.#dispatchScheduled = true
    this.#dispatchTurns.port2.postMessage(null)
  }

  #acceptClient(socket: AcceptedSocket): void {
    if (this.#disposed || !this.#listener || !this.#server) return
    if (this.#stationary && !this.#stationary.accept(socket.graphicsEligible)) {
      void this.#listener.closeClient(socket.client).catch(() => {})
      this.#emit({
        type: WorkerOutType.Error,
        message: 'Stationary session requires one graphics-ineligible client',
      })
      this.dispose()
      return
    }
    const transport = new LocalSocketTransport(
      this.#listener,
      socket,
      (fd) => this.#fds.get(fd)?.transferId,
    )
    void this.#pumpClient(socket.client, this.#server.accept(transport))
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

  #closeFd(fdNum: number): void {
    const entry = this.#fds.get(fdNum)
    if (!entry || entry.closed) return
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

  /** The host drops everything a client had when it disconnects, so nothing follows that. */
  #emitInTurn(connectionGen: number, keys: readonly string[], message: WorkerOutMessage): void {
    this.#turns.run(keys, async () => {
      if (this.#server?.getConnection(connectionGen)) this.#emit(message)
    })
  }

  #handleSurfaceCommitted(events: readonly SurfaceCommitEvent[]): void {
    const root = events[0]!
    const conn = this.#server?.getConnection(root.connectionGen)
    if (!conn) return
    this.#stationary?.validate(conn, events)
    const isCursor = this.#tryQueueCursorCommit(root)
    const drawn = isCursor ? events.slice(1) : events
    if (drawn.length > 0) this.#commits.push(conn, drawn)
  }

  /** The last message that names the surface, so it follows every commit that still does. */
  #handleSurfaceRetired(connectionGen: number, surfaceId: number, incarnation: number): void {
    const key = surfaceKey(connectionGen, surfaceId, incarnation)
    this.#commits.retire(key, () => {
      this.#surfaceStates.delete(key)
      this.#groupIds.delete(key)
      this.#emitInTurn(connectionGen, [key], {
        type: WorkerOutType.SurfaceRetired,
        connectionGen,
        surfaceId,
        surfaceIncarnation: incarnation,
      })
    })
  }

  /** Reads the pixels of one update, whose commits reach the page together. */
  #readCommit(
    conn: WaylandConnection,
    commitId: number,
    waited: readonly SurfaceCommitEvent[],
  ): void {
    this.#stationary?.read(commitId, waited)
    // The page may have got the pixels with an earlier commit, and the client has the buffer back.
    const events = waited.map((event) =>
      event.toRead?.stage === HoldStage.Ended ? { ...event, toRead: null } : event,
    )
    // Not left to the turn below: newer commits may end the holds before that starts.
    for (const { toRead } of events) if (toRead) conn.beginRead(toRead)
    for (const { surfaceId, webGpuBuffer, bufferChanged } of events) {
      const surface = conn.surfaces.get(surfaceId)
      if (surface) endReplacedHolds(conn, surface)
      if (webGpuBuffer && bufferChanged) conn.webGpu.passOn(webGpuBuffer)
    }
    this.#turns.run(events.map(commitKey), async () => {
      const payloads = await this.#readPayloads(conn, commitId, events)
      if (payloads) {
        // The turn ends here, as a WebGPU binding of the surface need not wait for the page.
        this.#commits.isRead(commitId, () => this.#passCommit(conn, commitId, events, payloads))
        return
      }
      this.#endReads(conn, events)
      if (!conn.dead) this.#stationary?.done(commitId)
      this.#commits.done(commitId)
    })
  }

  /** The page is ready for the update, or the client is gone. */
  #passCommit(
    conn: WaylandConnection,
    commitId: number,
    events: readonly SurfaceCommitEvent[],
    payloads: readonly SurfaceCommitPayload[],
  ): void {
    const isOutdated = payloads.some((payload, index) => this.#lacksPixels(events[index]!, payload))
    if (conn.dead || !isOutdated) {
      if (!conn.dead) this.#emitCommit(commitId, payloads)
      this.#endReads(conn, events)
      return
    }
    this.#turns.run(events.map(commitKey), async () => {
      const complete = await this.#readPayloads(conn, commitId, events, payloads)
      if (complete) this.#emitCommit(commitId, complete)
      else {
        if (!conn.dead) this.#stationary?.done(commitId)
        this.#commits.done(commitId)
      }
      this.#endReads(conn, events)
    })
  }

  #endReads(conn: WaylandConnection, events: readonly SurfaceCommitEvent[]): void {
    for (const { toRead } of events) if (toRead) conn.endRead(toRead)
  }

  /** The client gets back what the commit holds, and the page answers its frame callbacks. */
  #dropCommit(conn: WaylandConnection, { toRead, webGpuBuffer }: SurfaceCommitEvent): void {
    if (toRead) endHold(conn, toRead)
    if (webGpuBuffer) conn.webGpu.withdraw(webGpuBuffer)
    this.#emit({ type: WorkerOutType.FrameTickNeeded })
  }

  #tryQueueCursorCommit(event: SurfaceCommitEvent): boolean {
    const active = this.#activeCursors.get(event.connectionGen)
    if (
      !active ||
      active.surfaceId !== event.surfaceId ||
      active.surfaceIncarnation !== event.surfaceIncarnation
    ) {
      return false
    }
    const { connectionGen } = event
    this.#queueCursorImage(connectionGen, active)
    if (event.hasFrameCallbacks) {
      const message = { type: WorkerOutType.FrameTickNeeded }
      this.#emitInTurn(connectionGen, [cursorTurnKey(connectionGen)], message)
    }
    return true
  }

  #handleCursorUpdated(event: CursorUpdateEvent): void {
    const { connectionGen } = event
    if (event.surfaceId === null || event.surfaceIncarnation === null) {
      this.#activeCursors.delete(connectionGen)
      this.#queueCursor(connectionGen, async () => ({
        connectionGen,
        hidden: true,
        hotspotX: 0,
        hotspotY: 0,
        width: 0,
        height: 0,
        scale: 1,
        format: PixelFormatName.Argb8888,
        pixels: null,
      }))
      return
    }
    const active: ActiveCursorState = {
      surfaceId: event.surfaceId,
      surfaceIncarnation: event.surfaceIncarnation,
      hotspotX: event.hotspotX,
      hotspotY: event.hotspotY,
    }
    this.#activeCursors.set(connectionGen, active)
    this.#queueCursorImage(connectionGen, active)
  }

  #queueCursorImage(connectionGen: number, cursor: ActiveCursorState): void {
    const conn = this.#server?.getConnection(connectionGen)
    if (!conn || conn.dead) return
    const surface = conn.surfaces.get(cursor.surfaceId)
    if (!surface?.hold) return
    const { hold } = surface
    const buf = hold.buffer
    const scale = surface.committedScale > 0 ? surface.committedScale : 1
    const image: CursorImagePayload = {
      connectionGen,
      hidden: false,
      hotspotX: cursor.hotspotX,
      hotspotY: cursor.hotspotY,
      width: buf.width,
      height: buf.height,
      scale,
      format: toPixelFormatName(buf.format),
      pixels: null,
    }
    if (buf.width / scale > MAX_CURSOR_LOGICAL_PX || buf.height / scale > MAX_CURSOR_LOGICAL_PX) {
      endHold(conn, hold)
      this.#queueCursor(connectionGen, async () => image)
      return
    }
    const isHeld = hold.stage !== HoldStage.Ended && !buf.destroyed
    if (isHeld) conn.beginRead(hold)
    this.#queueCursor(connectionGen, async () => {
      try {
        return { ...image, pixels: await this.#cursorFrame(conn, hold, isHeld) }
      } finally {
        if (isHeld) conn.endRead(hold)
      }
    })
  }

  /** Reads a frame once, however often the client sets it as its cursor. */
  async #cursorFrame(
    conn: WaylandConnection,
    hold: BufferHold,
    isHeld: boolean,
  ): Promise<ArrayBuffer> {
    const known = this.#cursorPixels.get(hold)
    if (known) return known
    if (!isHeld) throw new Error('the client has its cursor buffer back')
    const pixels = await this.#readCursorPixels(conn, hold.buffer)
    this.#cursorPixels.set(hold, pixels)
    return pixels
  }

  /** An image that cannot be read is skipped, which leaves the cursor as it was. */
  #queueCursor(connectionGen: number, read: () => Promise<CursorImagePayload>): void {
    this.#turns.run([cursorTurnKey(connectionGen)], async () => {
      const cursor = await read()
      if (!this.#server?.getConnection(connectionGen)) return
      // Copied and not transferred, because `#cursorPixels` keeps them. They are small.
      this.#emit({ type: WorkerOutType.CursorUpdated, cursor })
    })
  }

  async #readCursorPixels(conn: WaylandConnection, buf: ShmBuffer): Promise<ArrayBuffer> {
    const handle = await this.#ensureReadFileHandle(buf.pool.fdHandle)
    if (!this.#readRects || conn.dead) throw new Error('cursor client closed')
    return this.#readRects.readRects({
      handle,
      offset: buf.offset,
      width: buf.width,
      height: buf.height,
      stride: buf.stride,
      bytesPerPixel: BYTES_PER_PIXEL,
      rects: [{ x: 0, y: 0, width: buf.width, height: buf.height }],
    })
  }

  #setHostSelection(text: string | null): void {
    const mimes = this.#selectionPipes.setHostClipboardText(text)
    this.#server?.setHostSelection(mimes)
  }

  #serveHostSelection(fdHandle: number): void {
    const entry = this.#fds.get(fdHandle)
    if (!this.#inputEnabled || !entry || entry.closed || !this.#listener) {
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

  #emitCommit(commitId: number, payloads: readonly SurfaceCommitPayload[]): void {
    this.#stationary?.pass(commitId, payloads)
    const transfers = payloads.flatMap(({ pixels }) => pixels ?? [])
    const [payload] = payloads
    if (payloads.length === 1) {
      this.#emit({ type: WorkerOutType.SurfaceCommit, commitId, payload: payload! }, transfers)
      return
    }
    const group = this.#ensureGroupId(commitKey(payload!))
    this.#emit(
      { type: WorkerOutType.SurfaceTreeCommit, commitId, group, updates: payloads },
      transfers,
    )
  }

  /** Reads an update, or what of it has become outdated. Returns `null` if the client is gone. */
  async #readPayloads(
    conn: WaylandConnection,
    commitId: number,
    events: readonly SurfaceCommitEvent[],
    earlier: readonly SurfaceCommitPayload[] = [],
  ): Promise<readonly SurfaceCommitPayload[] | null> {
    const payloads: SurfaceCommitPayload[] = []
    for (const [index, event] of events.entries()) {
      if (this.#disposed || conn.dead) return null
      if (this.#stationary && !this.#stationary.canRead(conn, event)) return null
      const known = earlier[index]
      const isKnown = known && !this.#lacksPixels(event, known)
      const payload = isKnown ? known : await this.#readSurfaceCommit(conn, event)
      if (!payload) return null
      if (this.#stationary && !isKnown && payload.pixels)
        this.#stationary.pixels(commitId, event, payload.pixels.byteLength)
      payloads.push(payload)
    }
    return this.#disposed || conn.dead ? null : payloads
  }

  /** Whether the page has meanwhile lost the frame that the pixels were to go on top of. */
  #lacksPixels(event: SurfaceCommitEvent, { pixels }: SurfaceCommitPayload): boolean {
    return pixels !== null && this.#surfaceStates.get(commitKey(event))?.prevGeom === null
  }

  async #readSurfaceCommit(
    conn: WaylandConnection,
    event: SurfaceCommitEvent,
  ): Promise<SurfaceCommitPayload | null> {
    const key = commitKey(event)
    if (event.frameMissing) this.#surfaceStates.delete(key)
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
    const rects = event.toRead
      ? resolveBufferDamage(state.prevGeom, nextGeom, event.surfaceDamage, event.bufferDamage)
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
      state.prevGeom = nextGeom
      const pixels = await this.#readPixels(conn, buf, rects)
      if (!pixels) return null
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

  async #readPixels(
    conn: WaylandConnection,
    buf: CommittedBufferSnapshot,
    rects: readonly Rect[],
  ): Promise<ArrayBuffer | null> {
    const handle = await this.#ensureReadFileHandle(buf.fdHandle)
    if (!this.#readRects || this.#disposed || conn.dead) return null
    return this.#readRects.readRects({
      handle,
      offset: buf.offset,
      width: buf.width,
      height: buf.height,
      stride: buf.stride,
      bytesPerPixel: BYTES_PER_PIXEL,
      rects,
    })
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

  #clearSurfaceGeom(connectionGen: number, surfaceId: number, incarnation: number): void {
    const state = this.#surfaceStates.get(surfaceKey(connectionGen, surfaceId, incarnation))
    if (state) state.prevGeom = null
  }

  #ensureSurfaceState(key: string): SurfaceReadState {
    let state = this.#surfaceStates.get(key)
    if (!state) {
      state = { prevGeom: null }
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
    this.#commits.disconnect(connectionGen)
    const prefix = `${connectionGen}:`
    for (const key of Array.from(this.#surfaceStates.keys())) {
      if (key.startsWith(prefix)) this.#surfaceStates.delete(key)
    }
    for (const key of Array.from(this.#groupIds.keys())) {
      if (key.startsWith(prefix)) this.#groupIds.delete(key)
    }
  }
}
