import {
  encodeMessage,
  InboundQueue,
  InterfaceName,
  ObjectIdRange,
  PROTOCOL_INTERFACES,
  WlDataDeviceEvent,
  WlRegistryRequest,
  type ClientTransport,
  type DecodedArg,
  type EncodeArg,
} from '../../../src/compositor'

export interface WireEvent {
  readonly objectId: number
  readonly opcode: number
  readonly args: DecodedArg[]
}

export class MockWaylandClient {
  readonly sentRaw: { bytes: Uint8Array; fds: number[] }[] = []
  readonly queue = new InboundQueue(1024 * 1024, 256, 65_536)
  readonly ifaceById = new Map<number, string>([[ObjectIdRange.DisplayId, InterfaceName.WlDisplay]])
  closed = false

  readonly transport: ClientTransport = {
    send: (bytes, fds) => {
      this.sentRaw.push({ bytes: bytes.slice(), fds: fds ? fds.slice() : [] })
      this.queue.push(bytes, fds ?? [])
    },
    close: () => {
      this.closed = true
    },
  }

  req(
    objectId: number,
    iface: string,
    opcode: number,
    args: readonly EncodeArg[] = [],
  ): { bytes: Uint8Array; fds: number[] } {
    return encodeMessage(objectId, opcode, PROTOCOL_INTERFACES[iface]!.requests[opcode]!, args)
  }

  bind(globalName: number, iface: string, version: number, id: number) {
    this.ifaceById.set(id, iface)
    return this.req(2, InterfaceName.WlRegistry, WlRegistryRequest.Bind, [
      globalName,
      { interfaceName: iface, version, id },
    ])
  }

  drainEvents(): WireEvent[] {
    const events: WireEvent[] = []
    while (true) {
      const header = this.queue.peekHeader()
      if (!header || !this.queue.hasMessage(header.size)) break
      const iface = this.ifaceById.get(header.objectId)
      if (!iface) {
        throw new Error(`mock client missing interface map for object ${header.objectId}`)
      }
      const spec = PROTOCOL_INTERFACES[iface]!.events[header.opcode]!
      const args = this.queue.consumeAndDecode(header, spec)
      if (iface === InterfaceName.WlDataDevice && header.opcode === WlDataDeviceEvent.DataOffer) {
        this.ifaceById.set(args[0] as number, InterfaceName.WlDataOffer)
      }
      events.push({ objectId: header.objectId, opcode: header.opcode, args })
    }
    return events
  }
}
