import {
  encodeMessage,
  InboundQueue,
  InterfaceName,
  PROTOCOL_INTERFACES,
  WlCompositorRequest,
  WlDisplayRequest,
  WlRegistryRequest,
  WlShmFormat,
  WlShmPoolRequest,
  WlSurfaceRequest,
  XdgSurfaceRequest,
  XdgToplevelRequest,
  XdgWmBaseRequest,
  type ClientTransport,
  type DecodedArg,
  type EncodeArg,
  type WaylandServer,
} from '../src/compositor/index'

export interface DecodedWireEvent {
  readonly objectId: number
  readonly opcode: number
  readonly args: readonly DecodedArg[]
}

export class RecordingTransport implements ClientTransport {
  readonly sentBytes: Uint8Array[] = []
  readonly sentFds: number[] = []
  closed = false

  send(bytes: Uint8Array, fds?: readonly number[]): void {
    this.sentBytes.push(bytes.slice())
    if (fds) this.sentFds.push(...fds)
  }

  close(): void {
    this.closed = true
  }

  drainBytes(): Uint8Array {
    return concatWaylandBytes(this.sentBytes.splice(0, this.sentBytes.length))
  }

  drainFds(): number[] {
    return this.sentFds.splice(0, this.sentFds.length)
  }
}

/** Connects a client. `send` hands the server some of its requests, which it handles in one turn. */
export function acceptClient(server: WaylandServer) {
  const transport = new RecordingTransport()
  const conn = server.accept(transport)
  const send = (...messages: Uint8Array[]) => {
    for (const message of messages) conn.feed(message)
    server.dispatchTurn()
  }
  return { transport, conn, send }
}

export function decodeWaylandEvents(
  bytes: Uint8Array,
  ifacesByObjectId: Readonly<Record<number, string>>,
  fds: readonly number[] = [],
): DecodedWireEvent[] {
  const queue = new InboundQueue(1024 * 1024, 256, 65_536)
  queue.push(bytes, fds)
  const out: DecodedWireEvent[] = []
  for (;;) {
    const header = queue.peekHeader()
    if (!header || !queue.hasMessage(header.size)) break
    const iface = ifacesByObjectId[header.objectId]
    const spec = iface ? PROTOCOL_INTERFACES[iface]?.events[header.opcode] : undefined
    if (!spec) {
      queue.consumeAndDecode(header, ['unknown', 1, ''])
      continue
    }
    const args = queue.consumeAndDecode(header, spec)
    out.push({ objectId: header.objectId, opcode: header.opcode, args })
  }
  return out
}

export function encodeWaylandReq(
  objectId: number,
  iface: string,
  opcode: number,
  args: readonly EncodeArg[] = [],
): Uint8Array {
  const spec = PROTOCOL_INTERFACES[iface]!.requests[opcode]!
  return encodeMessage(objectId, opcode, spec, args).bytes
}

export function bindWaylandGlobal(
  name: number,
  interfaceName: string,
  version: number,
  id: number,
): Uint8Array {
  return encodeWaylandReq(2, InterfaceName.WlRegistry, WlRegistryRequest.Bind, [
    name,
    { interfaceName, version, id },
  ])
}

export function concatWaylandBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

export function buildCoreGlobalsBatch(extra: readonly Uint8Array[] = []): Uint8Array {
  return concatWaylandBytes([
    encodeWaylandReq(1, InterfaceName.WlDisplay, WlDisplayRequest.GetRegistry, [2]),
    bindWaylandGlobal(1, InterfaceName.WlCompositor, 6, 3),
    bindWaylandGlobal(3, InterfaceName.WlShm, 1, 4),
    ...extra,
  ])
}

/** Creates toplevel 12 on surface 10; `beforeCommit` requests go in ahead of the initial commit. */
export function buildToplevelSetupBatch(
  title: string,
  beforeCommit: readonly Uint8Array[] = [],
): Uint8Array {
  return buildCoreGlobalsBatch(
    [
      bindWaylandGlobal(4, InterfaceName.XdgWmBase, 6, 5),
      encodeWaylandReq(3, InterfaceName.WlCompositor, WlCompositorRequest.CreateSurface, [10]),
      encodeWaylandReq(5, InterfaceName.XdgWmBase, XdgWmBaseRequest.GetXdgSurface, [11, 10]),
      encodeWaylandReq(11, InterfaceName.XdgSurface, XdgSurfaceRequest.GetToplevel, [12]),
      encodeWaylandReq(12, InterfaceName.XdgToplevel, XdgToplevelRequest.SetTitle, [title]),
    ].concat(beforeCommit, encodeWaylandReq(10, InterfaceName.WlSurface, WlSurfaceRequest.Commit)),
  )
}

export function buildShmFrameBatch(
  serial: number,
  size: number,
  damage: readonly [number, number, number, number],
  extraBeforeBuffer: readonly Uint8Array[] = [],
): Uint8Array {
  return concatWaylandBytes([
    encodeWaylandReq(11, InterfaceName.XdgSurface, XdgSurfaceRequest.AckConfigure, [serial]),
    ...extraBeforeBuffer,
    encodeWaylandReq(20, InterfaceName.WlShmPool, WlShmPoolRequest.CreateBuffer, [
      21,
      0,
      size,
      size,
      size * 4,
      WlShmFormat.Xrgb8888,
    ]),
    encodeWaylandReq(10, InterfaceName.WlSurface, WlSurfaceRequest.Attach, [21, 0, 0]),
    encodeWaylandReq(10, InterfaceName.WlSurface, WlSurfaceRequest.DamageBuffer, damage),
    encodeWaylandReq(10, InterfaceName.WlSurface, WlSurfaceRequest.Frame, [30]),
    encodeWaylandReq(10, InterfaceName.WlSurface, WlSurfaceRequest.Commit),
  ])
}
