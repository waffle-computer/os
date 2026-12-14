import {
  encodeMessage,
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
  type EncodeArg,
} from '../src/compositor/index'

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

export function buildToplevelSetupBatch(title: string): Uint8Array {
  return buildCoreGlobalsBatch([
    bindWaylandGlobal(4, InterfaceName.XdgWmBase, 6, 5),
    encodeWaylandReq(3, InterfaceName.WlCompositor, WlCompositorRequest.CreateSurface, [10]),
    encodeWaylandReq(5, InterfaceName.XdgWmBase, XdgWmBaseRequest.GetXdgSurface, [11, 10]),
    encodeWaylandReq(11, InterfaceName.XdgSurface, XdgSurfaceRequest.GetToplevel, [12]),
    encodeWaylandReq(12, InterfaceName.XdgToplevel, XdgToplevelRequest.SetTitle, [title]),
    encodeWaylandReq(10, InterfaceName.WlSurface, WlSurfaceRequest.Commit),
  ])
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
