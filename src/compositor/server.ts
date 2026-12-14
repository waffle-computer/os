import { WaylandConnection, type GlobalSpec } from './connection'
import {
  DEFAULT_COMPOSITOR_QUOTAS,
  DEFAULT_OUTPUT_CONFIG,
  type ClientTransport,
  type CompositorQuotas,
  type CompositorSink,
  type OutputConfig,
} from './ports'
import { InterfaceName } from './protocol/enums'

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
]

export interface WaylandServerOptions {
  readonly sink: CompositorSink
  readonly quotas?: Partial<CompositorQuotas>
  readonly output?: Partial<OutputConfig>
  readonly globals?: readonly GlobalSpec[]
}

export class WaylandServer {
  readonly #sink: CompositorSink
  readonly #quotas: CompositorQuotas
  readonly #globals: readonly GlobalSpec[]
  readonly #connections = new Map<number, WaylandConnection>()
  readonly #rotationOrder: number[] = []
  #outputConfig: OutputConfig
  #nextConnectionGen = 1
  #nextSerial = 1
  #nextIncarnation = 1
  #rotationCursor = 0
  #disposed = false

  constructor(options: WaylandServerOptions) {
    this.#sink = options.sink
    this.#quotas = { ...DEFAULT_COMPOSITOR_QUOTAS, ...options.quotas }
    this.#outputConfig = { ...DEFAULT_OUTPUT_CONFIG, ...options.output }
    this.#globals = options.globals ?? DEFAULT_ADVERTISED_GLOBALS
  }

  get connectionCount(): number {
    return this.#connections.size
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
    const wrappedSink: CompositorSink = {
      ...this.#sink,
      onClientDisconnected: (gen) => {
        this.#removeConnection(gen)
        this.#sink.onClientDisconnected?.(gen)
      },
    }
    const conn = new WaylandConnection(transport, {
      connectionGen,
      quotas: this.#quotas,
      sink: wrappedSink,
      globals: this.#globals,
      outputConfig: this.#outputConfig,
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

  #removeConnection(connectionGen: number): void {
    this.#connections.delete(connectionGen)
    const idx = this.#rotationOrder.indexOf(connectionGen)
    if (idx >= 0) this.#rotationOrder.splice(idx, 1)
  }
}
