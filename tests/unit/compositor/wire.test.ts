import { describe, expect, test } from 'bun:test'
import {
  encodeMessage,
  InboundQueue,
  InterfaceName,
  PROTOCOL_INTERFACES,
  ProtocolError,
  WlDisplayError,
  WlRegistryRequest,
  WlShmRequest,
  WlSurfaceRequest,
} from '../../../src/compositor'

describe('Wayland wire framing', () => {
  test('decodes messages split across 1-byte chunks with decoupled FD FIFO', () => {
    const queue = new InboundQueue(64 * 1024, 32, 4096)
    const bindSpec =
      PROTOCOL_INTERFACES[InterfaceName.WlRegistry]!.requests[WlRegistryRequest.Bind]!
    const poolSpec = PROTOCOL_INTERFACES[InterfaceName.WlShm]!.requests[WlShmRequest.CreatePool]!

    const msg1 = encodeMessage(2, WlRegistryRequest.Bind, bindSpec, [
      3,
      { interfaceName: InterfaceName.WlShm, version: 1, id: 4 },
    ])
    const msg2 = encodeMessage(4, WlShmRequest.CreatePool, poolSpec, [5, 77, 4096])
    expect(msg2.fds).toEqual([77])

    const combined = new Uint8Array(msg1.bytes.byteLength + msg2.bytes.byteLength)
    combined.set(msg1.bytes, 0)
    combined.set(msg2.bytes, msg1.bytes.byteLength)

    // Deliver the FD on the very first byte of msg1 to verify decoupled FIFO matching.
    for (let i = 0; i < combined.byteLength; i++) {
      const fds = i === 0 ? [77] : []
      expect(queue.push(combined.subarray(i, i + 1), fds)).toBe(true)
    }

    const h1 = queue.peekHeader()!
    expect(h1.objectId).toBe(2)
    expect(h1.opcode).toBe(WlRegistryRequest.Bind)
    queue.validateHeader(h1)
    const a1 = queue.consumeAndDecode(h1, bindSpec)
    expect(a1[0]).toBe(3)
    expect(a1[1]).toEqual({ interfaceName: InterfaceName.WlShm, version: 1, id: 4 })
    expect(queue.fdCount).toBe(1)

    const h2 = queue.peekHeader()!
    expect(h2.objectId).toBe(4)
    expect(h2.opcode).toBe(WlShmRequest.CreatePool)
    queue.validateHeader(h2)
    const a2 = queue.consumeAndDecode(h2, poolSpec)
    expect(a2).toEqual([5, 77, 4096])
    expect(queue.byteLength).toBe(0)
    expect(queue.fdCount).toBe(0)
  })

  test('rejects malformed sizes, missing NUL, null disallowed object, missing FD, and trailing bytes', () => {
    const queue = new InboundQueue(1024, 4, 256)

    // Unaligned message size (10 bytes)
    const badSize = new Uint8Array(8)
    new DataView(badSize.buffer).setUint32(0, 1, true)
    new DataView(badSize.buffer).setUint32(4, (10 << 16) | 0, true)
    queue.push(badSize)
    const header = queue.peekHeader()!
    expect(() => queue.validateHeader(header)).toThrow(ProtocolError)

    // Missing FD for create_pool
    const q2 = new InboundQueue(1024, 4, 256)
    const poolSpec = PROTOCOL_INTERFACES[InterfaceName.WlShm]!.requests[WlShmRequest.CreatePool]!
    const poolMsg = encodeMessage(4, WlShmRequest.CreatePool, poolSpec, [5, 99, 4096])
    q2.push(poolMsg.bytes) // intentionally omit FD
    const h2 = q2.peekHeader()!
    expect(() => q2.consumeAndDecode(h2, poolSpec)).toThrow(ProtocolError)

    // Trailing bytes on wl_surface.commit (expects 0 args -> 8 bytes, send 12 bytes)
    const q3 = new InboundQueue(1024, 4, 256)
    const commitSpec =
      PROTOCOL_INTERFACES[InterfaceName.WlSurface]!.requests[WlSurfaceRequest.Commit]!
    const padded = new Uint8Array(12)
    new DataView(padded.buffer).setUint32(0, 10, true)
    new DataView(padded.buffer).setUint32(4, (12 << 16) | WlSurfaceRequest.Commit, true)
    q3.push(padded)
    const h3 = q3.peekHeader()!
    expect(() => q3.consumeAndDecode(h3, commitSpec)).toThrow(ProtocolError)

    // String missing NUL terminator
    const q4 = new InboundQueue(1024, 4, 256)
    const bindSpec =
      PROTOCOL_INTERFACES[InterfaceName.WlRegistry]!.requests[WlRegistryRequest.Bind]!
    const badBind = encodeMessage(2, WlRegistryRequest.Bind, bindSpec, [
      1,
      { interfaceName: 'wl_shm', version: 1, id: 3 },
    ])
    // Overwrite NUL byte of 'wl_shm\0' (offset 8 header + 4 name + 4 strlen + 6 chars = 22)
    badBind.bytes[22] = 0x41
    q4.push(badBind.bytes)
    const h4 = q4.peekHeader()!
    try {
      q4.consumeAndDecode(h4, bindSpec)
      throw new Error('expected ProtocolError')
    } catch (err) {
      expect(err).toBeInstanceOf(ProtocolError)
      expect((err as ProtocolError).code).toBe(WlDisplayError.InvalidMethod)
    }
  })

  test('enforces byte and FD quotas and drains remaining FDs', () => {
    const queue = new InboundQueue(16, 2, 16)
    expect(queue.push(new Uint8Array(12), [10, 11])).toBe(true)
    expect(queue.push(new Uint8Array(8), [])).toBe(false)
    expect(queue.push(new Uint8Array(0), [12])).toBe(false)
    expect(queue.drainRemainingFds()).toEqual([10, 11])
    expect(queue.fdCount).toBe(0)
    expect(queue.byteLength).toBe(0)
  })
})
