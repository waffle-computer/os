import {
  InterfaceName,
  WlCompositorRequest,
  WlPointerRequest,
  WlSeatRequest,
  WlShmFormat,
  WlShmPoolRequest,
  WlShmRequest,
  WlSubcompositorRequest,
  WlSurfaceRequest,
  XdgPositionerRequest,
  XdgSurfaceEvent,
  XdgSurfaceRequest,
  XdgWmBaseRequest,
} from '../../../src/compositor/index'
import { bindWaylandGlobal, buildCoreGlobalsBatch, encodeWaylandReq } from '../../wayland-helpers'
import type { ReadGate } from './worker-harness'

export const CLIENT = 1
/** The name of the GPU manager global, the last one a graphics client is offered. */
export const GPU_MANAGER_GLOBAL = 12

export const Id = {
  Compositor: 3,
  Shm: 4,
  WmBase: 5,
  Subcompositor: 6,
  Seat: 7,
  Pointer: 8,
  GpuManager: 9,
  Parent: 10,
  Child: 11,
  Grandchild: 12,
  ParentXdg: 13,
  ParentRole: 14,
  ChildXdg: 15,
  ChildRole: 16,
  Positioner: 17,
  ChildSub: 18,
  GrandchildSub: 19,
  Pool: 20,
  WideBuffer: 21,
  SmallBuffer: 22,
  ChildGpu: 23,
  TinyBuffer: 24,
  FrameCallback: 25,
  Inner: 26,
  InnerSub: 27,
} as const

/** Buffer widths, which tell the pixel reads and the frames on screen apart. */
export const WIDE = 16
export const SMALL = 8
export const TINY = 4
export const NO_BUFFER = 0

const compositor = (opcode: number, args: number[]) =>
  encodeWaylandReq(Id.Compositor, InterfaceName.WlCompositor, opcode, args)
const wmBase = (opcode: number, args: number[]) =>
  encodeWaylandReq(Id.WmBase, InterfaceName.XdgWmBase, opcode, args)
const positioner = (opcode: number, args: number[]) =>
  encodeWaylandReq(Id.Positioner, InterfaceName.XdgPositioner, opcode, args)
const createBuffer = (id: number, size: number) =>
  encodeWaylandReq(Id.Pool, InterfaceName.WlShmPool, WlShmPoolRequest.CreateBuffer, [
    id,
    0,
    size,
    size,
    size * 4,
    WlShmFormat.Argb8888,
  ])

export const surface = (id: number, opcode: number, args: number[] = []) =>
  encodeWaylandReq(id, InterfaceName.WlSurface, opcode, args)
export const subsurface = (id: number, opcode: number, args: number[] = []) =>
  encodeWaylandReq(id, InterfaceName.WlSubsurface, opcode, args)
export const commit = (id: number) => surface(id, WlSurfaceRequest.Commit)
export const draw = (id: number, buffer: number) => [
  surface(id, WlSurfaceRequest.Attach, [buffer, 0, 0]),
  surface(id, WlSurfaceRequest.DamageBuffer, [0, 0, WIDE, WIDE]),
  commit(id),
]
export const unmap = (id: number) => [
  surface(id, WlSurfaceRequest.Attach, [NO_BUFFER, 0, 0]),
  commit(id),
]
export const makeSubsurface = (id: number, child: number, parent: number) =>
  encodeWaylandReq(
    Id.Subcompositor,
    InterfaceName.WlSubcompositor,
    WlSubcompositorRequest.GetSubsurface,
    [id, child, parent],
  )

/** Globals, the surfaces, and one buffer of each width. */
export const setup = [
  buildCoreGlobalsBatch(),
  bindWaylandGlobal(2, InterfaceName.WlSubcompositor, 1, Id.Subcompositor),
  bindWaylandGlobal(4, InterfaceName.XdgWmBase, 6, Id.WmBase),
  bindWaylandGlobal(6, InterfaceName.WlSeat, 7, Id.Seat),
  compositor(WlCompositorRequest.CreateSurface, [Id.Parent]),
  compositor(WlCompositorRequest.CreateSurface, [Id.Child]),
  compositor(WlCompositorRequest.CreateSurface, [Id.Grandchild]),
  compositor(WlCompositorRequest.CreateSurface, [Id.Inner]),
  encodeWaylandReq(Id.Shm, InterfaceName.WlShm, WlShmRequest.CreatePool, [
    Id.Pool,
    0,
    WIDE * WIDE * 4,
  ]),
  createBuffer(Id.WideBuffer, WIDE),
  createBuffer(Id.SmallBuffer, SMALL),
  createBuffer(Id.TinyBuffer, TINY),
]

/** Makes the parent surface a window. It maps once its configure is acknowledged. */
export const openWindow = [
  wmBase(XdgWmBaseRequest.GetXdgSurface, [Id.ParentXdg, Id.Parent]),
  encodeWaylandReq(Id.ParentXdg, InterfaceName.XdgSurface, XdgSurfaceRequest.GetToplevel, [
    Id.ParentRole,
  ]),
  commit(Id.Parent),
]

/** Makes the child surface a popup of that window. */
export const openPopup = [
  wmBase(XdgWmBaseRequest.CreatePositioner, [Id.Positioner]),
  positioner(XdgPositionerRequest.SetSize, [WIDE, WIDE]),
  positioner(XdgPositionerRequest.SetAnchorRect, [0, 0, 1, 1]),
  wmBase(XdgWmBaseRequest.GetXdgSurface, [Id.ChildXdg, Id.Child]),
  encodeWaylandReq(Id.ChildXdg, InterfaceName.XdgSurface, XdgSurfaceRequest.GetPopup, [
    Id.ChildRole,
    Id.ParentXdg,
    Id.Positioner,
  ]),
  commit(Id.Child),
]

export async function ackConfigure(gate: ReadGate, xdgId: number): Promise<void> {
  const configures = () =>
    gate
      .events(CLIENT)
      .filter((e) => e.objectId === xdgId && e.opcode === XdgSurfaceEvent.Configure)
  await gate.waitFor(() => configures().length > 0, 'a configure')
  const serial = configures().at(-1)!.firstArg
  await gate.send(CLIENT, [
    encodeWaylandReq(xdgId, InterfaceName.XdgSurface, XdgSurfaceRequest.AckConfigure, [serial]),
  ])
}

export const getPointer = encodeWaylandReq(
  Id.Seat,
  InterfaceName.WlSeat,
  WlSeatRequest.GetPointer,
  [Id.Pointer],
)

export const setCursor = (serial: number, id: number) =>
  encodeWaylandReq(Id.Pointer, InterfaceName.WlPointer, WlPointerRequest.SetCursor, [
    serial,
    id,
    0,
    0,
  ])
