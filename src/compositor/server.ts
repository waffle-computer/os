import { WaylandConnection, type GlobalSpec } from './connection'
import {
  DEFAULT_COMPOSITOR_QUOTAS,
  DEFAULT_OUTPUT_CONFIG,
  type ClientTransport,
  type CompositorQuotas,
  type CompositorSink,
  type KeymapSpec,
  type OutputConfig,
  type SelectionOfferEvent,
} from './ports'
import { InterfaceName } from './protocol/enums'
import type { DataDeviceState, DataSourceState } from './seat-output'
import { ServedKeymap } from './served-keymap'

export const DEFAULT_ADVERTISED_GLOBALS: readonly GlobalSpec[] = [
  { name: 1, iface: InterfaceName.WlCompositor, version: 6 },
  { name: 2, iface: InterfaceName.WlSubcompositor, version: 1 },
  { name: 3, iface: InterfaceName.WlShm, version: 1 },
  { name: 4, iface: InterfaceName.XdgWmBase, version: 6 },
  { name: 5, iface: InterfaceName.WlOutput, version: 4 },
  { name: 6, iface: InterfaceName.WlSeat, version: 7 },
  { name: 7, iface: InterfaceName.WlDataDeviceManager, version: 3 },
  { name: 8, iface: InterfaceName.WpViewporter, version: 1 },
  { name: 9, iface: InterfaceName.WpFractionalScaleManagerV1, version: 1 },
  { name: 10, iface: InterfaceName.ZxdgDecorationManagerV1, version: 1 },
  { name: 11, iface: InterfaceName.ZwpTextInputManagerV3, version: 1 },
  { name: 12, iface: InterfaceName.WaffleWebgpuManagerV1, version: 1 },
  { name: 13, iface: InterfaceName.ZwpRelativePointerManagerV1, version: 1 },
  { name: 14, iface: InterfaceName.ZwpPointerConstraintsV1, version: 1 },
]

export type GlobalSelection =
  | {
      readonly kind: 'client'
      readonly connectionGen: number
      readonly source: DataSourceState
      readonly mimeTypes: readonly string[]
    }
  | {
      readonly kind: 'host'
      readonly mimeTypes: readonly string[]
    }

export interface WaylandServerOptions {
  readonly webGpuCapable?: boolean
  readonly sink: CompositorSink
  readonly quotas?: Partial<CompositorQuotas>
  readonly output?: Partial<OutputConfig>
  readonly globals?: readonly GlobalSpec[]
}

export class WaylandServer {
  readonly #sink: CompositorSink
  readonly #quotas: CompositorQuotas
  readonly #globals: readonly GlobalSpec[]
  readonly #gpuGlobals: readonly GlobalSpec[]
  readonly #webGpuCapable: boolean
  readonly #connections = new Map<number, WaylandConnection>()
  readonly #rotationOrder: number[] = []
  #outputConfig: OutputConfig
  #selection: GlobalSelection | null = null
  #focusedConnectionGen: number | null = null
  #nextConnectionGen = 1
  #nextSerial = 1
  #nextIncarnation = 1
  #rotationCursor = 0
  #keymap: ServedKeymap | null = null
  #disposed = false

  constructor(options: WaylandServerOptions) {
    this.#sink = options.sink
    this.#quotas = { ...DEFAULT_COMPOSITOR_QUOTAS, ...options.quotas }
    this.#outputConfig = { ...DEFAULT_OUTPUT_CONFIG, ...options.output }
    const globals = options.globals ?? DEFAULT_ADVERTISED_GLOBALS
    this.#globals = globals.filter((global) => global.iface !== InterfaceName.WaffleWebgpuManagerV1)
    this.#webGpuCapable = options.webGpuCapable === true
    this.#gpuGlobals = globals
  }

  get connectionCount(): number {
    return this.#connections.size
  }

  /** Gives every keyboard a new keymap, and takes over its file. */
  setKeymap(spec: KeymapSpec): void {
    this.#keymap?.replace()
    this.#keymap = new ServedKeymap(spec, (fdHandle) => this.#sink.closeFd(fdHandle))
    for (const conn of this.#connections.values()) conn.setKeymap(this.#keymap)
  }

  get disposed(): boolean {
    return this.#disposed
  }

  accept(transport: ClientTransport): WaylandConnection {
    if (this.#disposed) {
      transport.close()
      throw new Error('WaylandServer is disposed')
    }
    const connectionGen = this.#nextConnectionGen++
    const peer = transport.peer
    const gpuPeer =
      this.#webGpuCapable && peer?.graphicsEligible === true && peer.generation !== undefined
        ? { pid: peer.credentials.pid, generation: peer.generation }
        : undefined
    const wrappedSink: CompositorSink = {
      ...this.#sink,
      onSelectionChanged: (event) => {
        this.#handleClientSelectionChanged(event)
        this.#sink.onSelectionChanged?.(event)
      },
      onClientDisconnected: (gen) => {
        this.#removeConnection(gen)
        this.#sink.onClientDisconnected?.(gen)
      },
    }
    const conn = new WaylandConnection(transport, {
      connectionGen,
      quotas: this.#quotas,
      sink: wrappedSink,
      globals: gpuPeer ? this.#gpuGlobals : this.#globals,
      outputConfig: this.#outputConfig,
      keymap: this.#keymap,
      resolveConnection: (gen) => this.#connections.get(gen),
      onKeyboardLeft: () => {
        if (this.#focusedConnectionGen === connectionGen) this.#focusedConnectionGen = null
      },
      onDataDevice: (device) => {
        if (this.#focusedConnectionGen !== connectionGen) return
        this.#deliverSelectionToConnection(connectionGen, [device])
      },
      gpuPeer,
      nextSerial: () => this.#allocateSerial(),
      nextIncarnation: () => this.#nextIncarnation++,
    })
    this.#connections.set(connectionGen, conn)
    this.#rotationOrder.push(connectionGen)
    return conn
  }

  getConnection(connectionGen: number): WaylandConnection | undefined {
    return this.#connections.get(connectionGen)
  }

  hasPendingMessages(): boolean {
    if (this.#disposed) return false
    for (const conn of this.#connections.values()) {
      if (!conn.dead && conn.hasPendingMessage()) return true
    }
    return false
  }

  dispatchTurn(maxMessagesPerClient: number = this.#quotas.maxMessagesPerTurn): number {
    if (this.#disposed || this.#rotationOrder.length === 0) return 0
    const count = this.#rotationOrder.length
    let total = 0
    const start = this.#rotationCursor % count
    for (let offset = 0; offset < count; offset++) {
      const idx = (start + offset) % count
      const gen = this.#rotationOrder[idx]
      if (gen === undefined) continue
      const conn = this.#connections.get(gen)
      if (!conn || conn.dead) continue
      total += conn.dispatchBatch(maxMessagesPerClient)
    }
    if (this.#rotationOrder.length > 0) {
      this.#rotationCursor = (start + 1) % this.#rotationOrder.length
    }
    return total
  }

  endPointerInput(timeMs: number): void {
    for (const conn of this.#connections.values()) {
      if (!conn.dead) conn.endPointerInput(timeMs)
    }
  }

  tickFrame(timestampMs: number): number {
    if (this.#disposed) return 0
    let delivered = 0
    for (const conn of this.#connections.values()) {
      delivered += conn.tickFrame(timestampMs)
    }
    return delivered
  }

  updateOutput(patch: Partial<OutputConfig>): void {
    this.#outputConfig = { ...this.#outputConfig, ...patch }
    for (const conn of this.#connections.values()) {
      conn.updateOutputConfig(this.#outputConfig)
    }
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    const conns = Array.from(this.#connections.values())
    this.#connections.clear()
    this.#rotationOrder.length = 0
    for (const conn of conns) {
      conn.dispose()
    }
  }

  #allocateSerial(): number {
    const next = this.#nextSerial
    this.#nextSerial = next >= 0xffffffff ? 1 : next + 1
    return next
  }

  get activeSelection(): GlobalSelection | null {
    return this.#selection
  }

  setHostSelection(mimeTypes: readonly string[]): void {
    this.#cancelPreviousClientSelection(null, null)
    this.#selection = mimeTypes.length > 0 ? { kind: 'host', mimeTypes: mimeTypes.slice() } : null
    if (this.#focusedConnectionGen !== null) {
      this.#deliverSelectionToConnection(this.#focusedConnectionGen)
    }
  }

  /** The client gets the keyboard next. It has it until its connection says that it left. */
  notifyKeyboardFocus(connectionGen: number): void {
    this.#focusedConnectionGen = connectionGen
    this.#deliverSelectionToConnection(connectionGen)
  }

  #handleClientSelectionChanged(event: SelectionOfferEvent): void {
    const conn = this.#connections.get(event.connectionGen)
    if (!conn || conn.dead) return
    const source = conn.activeSelectionSource
    if (!source || event.sourceId === null) {
      if (
        this.#selection?.kind === 'client' &&
        this.#selection.connectionGen === event.connectionGen
      ) {
        this.#selection = null
        if (this.#focusedConnectionGen !== null) {
          this.#deliverSelectionToConnection(this.#focusedConnectionGen)
        }
      }
      return
    }
    this.#cancelPreviousClientSelection(event.connectionGen, source.id)
    this.#selection = {
      kind: 'client',
      connectionGen: event.connectionGen,
      source,
      mimeTypes: event.mimeTypes.slice(),
    }
    if (this.#focusedConnectionGen !== null) {
      this.#deliverSelectionToConnection(this.#focusedConnectionGen)
    }
  }

  #cancelPreviousClientSelection(nextGen: number | null, nextSourceId: number | null): void {
    if (this.#selection?.kind !== 'client') return
    if (this.#selection.connectionGen === nextGen && this.#selection.source.id === nextSourceId) {
      return
    }
    const prevConn = this.#connections.get(this.#selection.connectionGen)
    if (prevConn && !prevConn.dead) {
      prevConn.sendDataSourceCancelled(this.#selection.source)
      if (prevConn.activeSelectionSource === this.#selection.source) {
        prevConn.setActiveSelectionSource(null)
      }
    }
  }

  /** Offers the selection to these data devices of the client, or to all it has. */
  #deliverSelectionToConnection(connectionGen: number, devices?: readonly DataDeviceState[]): void {
    const target = this.#connections.get(connectionGen)
    if (!target || target.dead) return
    if (!this.#selection) {
      target.publishSelectionOffer(null, [], null, false, devices)
      return
    }
    if (this.#selection.kind === 'host') {
      target.publishSelectionOffer(null, this.#selection.mimeTypes, null, true, devices)
      return
    }
    target.publishSelectionOffer(
      this.#selection.source,
      this.#selection.mimeTypes,
      this.#selection.connectionGen,
      false,
      devices,
    )
  }

  #removeConnection(connectionGen: number): void {
    this.#connections.delete(connectionGen)
    const idx = this.#rotationOrder.indexOf(connectionGen)
    if (idx >= 0) this.#rotationOrder.splice(idx, 1)
    if (this.#focusedConnectionGen === connectionGen) {
      this.#focusedConnectionGen = null
    }
    if (this.#selection?.kind === 'client' && this.#selection.connectionGen === connectionGen) {
      this.#selection = null
      if (this.#focusedConnectionGen !== null) {
        this.#deliverSelectionToConnection(this.#focusedConnectionGen)
      }
    }
  }
}
