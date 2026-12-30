import {
  InterfaceName,
  WaffleWebgpuManagerV1Request,
  WaffleWebgpuSurfaceV1Request,
  WlBufferRequest,
  WlCompositorRequest,
  WlDataDeviceManagerRequest,
  WlPointerRequest,
  WlRegionRequest,
  WlSeatRequest,
  WlShmFormat,
  WlShmPoolRequest,
  WlShmRequest,
  WlSubcompositorRequest,
  WlSubsurfaceRequest,
  WlSurfaceRequest,
  XdgPopupRequest,
  XdgPositionerRequest,
  XdgSurfaceEvent,
  XdgSurfaceRequest,
  XdgToplevelRequest,
  XdgWmBaseRequest,
} from '../../../src/compositor/index'
import { bindWaylandGlobal, buildCoreGlobalsBatch, encodeWaylandReq } from '../../wayland-helpers'
import type { ReadGate } from './worker-harness'

export const CLIENT = 1
/** The name of the GPU manager global, the last one a graphics client is offered. */
const GPU_MANAGER_GLOBAL = 12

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
  Other: 28,
  OtherXdg: 29,
  OtherRole: 30,
  Region: 31,
  ParentSub: 32,
  Touch: 33,
  Keyboard: 34,
  DataDeviceManager: 35,
  DataDevice: 36,
  LateDataDevice: 37,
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
export const positioner = (opcode: number, args: number[] = []) =>
  encodeWaylandReq(Id.Positioner, InterfaceName.XdgPositioner, opcode, args)
export const createPool = (id: number, byteLength: number) =>
  encodeWaylandReq(Id.Shm, InterfaceName.WlShm, WlShmRequest.CreatePool, [id, 0, byteLength])
export const createBuffer = (id: number, size: number, pool: number = Id.Pool, offset = 0) =>
  encodeWaylandReq(pool, InterfaceName.WlShmPool, WlShmPoolRequest.CreateBuffer, [
    id,
    offset,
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

export const requestFrame = (id: number, callback: number) =>
  surface(id, WlSurfaceRequest.Frame, [callback])

export const createSurface = (id: number) => compositor(WlCompositorRequest.CreateSurface, [id])

/** The requests of a `wl_subsurface`, by its own id. Siblings are named by their surface. */
export const place = (id: number, x: number, y: number) =>
  subsurface(id, WlSubsurfaceRequest.SetPosition, [x, y])
export const setDesync = (id: number) => subsurface(id, WlSubsurfaceRequest.SetDesync)
export const setSync = (id: number) => subsurface(id, WlSubsurfaceRequest.SetSync)
export const leave = (id: number) => subsurface(id, WlSubsurfaceRequest.Destroy)
export const below = (id: number, sibling: number) =>
  subsurface(id, WlSubsurfaceRequest.PlaceBelow, [sibling])
export const above = (id: number, sibling: number) =>
  subsurface(id, WlSubsurfaceRequest.PlaceAbove, [sibling])
export const destroySurface = (id: number) => surface(id, WlSurfaceRequest.Destroy)
export const setScale = (id: number, scale: number) =>
  surface(id, WlSurfaceRequest.SetBufferScale, [scale])
export const setTransform = (id: number, transform: number) =>
  surface(id, WlSurfaceRequest.SetBufferTransform, [transform])
export const destroyBuffer = (id: number) =>
  encodeWaylandReq(id, InterfaceName.WlBuffer, WlBufferRequest.Destroy)

export const bindGpuManager = bindWaylandGlobal(
  GPU_MANAGER_GLOBAL,
  InterfaceName.WaffleWebgpuManagerV1,
  1,
  Id.GpuManager,
)
/** Binds a surface to the client's WebGPU. Its frames may come once the worker has answered. */
export const bindGpu = (id: number, surfaceId: number) =>
  encodeWaylandReq(
    Id.GpuManager,
    InterfaceName.WaffleWebgpuManagerV1,
    WaffleWebgpuManagerV1Request.GetSurface,
    [id, surfaceId],
  )
export const unbindGpu = (id: number) =>
  encodeWaylandReq(id, InterfaceName.WaffleWebgpuSurfaceV1, WaffleWebgpuSurfaceV1Request.Destroy)

export interface GpuFrame {
  readonly buffer: number
  readonly ticket: number
  readonly size: number
}

/** Makes a square frame of a binding the next buffer of its surface. */
export const attachGpu = (
  gpu: number,
  surfaceId: number,
  { buffer, ticket, size }: GpuFrame,
  generation = 1,
) => [
  encodeWaylandReq(
    gpu,
    InterfaceName.WaffleWebgpuSurfaceV1,
    WaffleWebgpuSurfaceV1Request.RedeemTicket,
    [buffer, ticket, generation, size, size],
  ),
  surface(surfaceId, WlSurfaceRequest.Attach, [buffer, 0, 0]),
]

/** Globals, the surfaces, and one buffer of each width. */
export const setup = [
  buildCoreGlobalsBatch(),
  bindWaylandGlobal(2, InterfaceName.WlSubcompositor, 1, Id.Subcompositor),
  bindWaylandGlobal(4, InterfaceName.XdgWmBase, 6, Id.WmBase),
  bindWaylandGlobal(6, InterfaceName.WlSeat, 7, Id.Seat),
  createSurface(Id.Parent),
  createSurface(Id.Child),
  createSurface(Id.Grandchild),
  createSurface(Id.Inner),
  createSurface(Id.Other),
  createPool(Id.Pool, WIDE * WIDE * 4),
  createBuffer(Id.WideBuffer, WIDE),
  createBuffer(Id.SmallBuffer, SMALL),
  createBuffer(Id.TinyBuffer, TINY),
]

/**
 * The parent surface as a desynchronized subsurface of one that never draws. The worker reads its
 * frames as it does a window's, and there is no configure to wait for.
 */
export const setupDrawn = setup.concat(
  makeSubsurface(Id.ParentSub, Id.Parent, Id.Other),
  subsurface(Id.ParentSub, WlSubsurfaceRequest.SetDesync),
)

export const getXdgSurface = (xdgId: number, id: number) =>
  wmBase(XdgWmBaseRequest.GetXdgSurface, [xdgId, id])
export const getToplevel = (xdgId: number, roleId: number) =>
  encodeWaylandReq(xdgId, InterfaceName.XdgSurface, XdgSurfaceRequest.GetToplevel, [roleId])
export const destroyToplevel = (roleId: number) =>
  encodeWaylandReq(roleId, InterfaceName.XdgToplevel, XdgToplevelRequest.Destroy)
export const destroyXdgSurface = (xdgId: number) =>
  encodeWaylandReq(xdgId, InterfaceName.XdgSurface, XdgSurfaceRequest.Destroy)

/** Makes a surface a window. It maps once its configure is acknowledged. */
const openToplevel = (id: number, xdgId: number, roleId: number) => [
  getXdgSurface(xdgId, id),
  getToplevel(xdgId, roleId),
  commit(id),
]
export const openWindow = openToplevel(Id.Parent, Id.ParentXdg, Id.ParentRole)
export const openOther = openToplevel(Id.Other, Id.OtherXdg, Id.OtherRole)

/** The window geometry of a window or popup, by its `xdg_surface`. */
export const setGeometry = (
  xdgId: number,
  { x, y, width, height }: { x: number; y: number; width: number; height: number },
) =>
  encodeWaylandReq(xdgId, InterfaceName.XdgSurface, XdgSurfaceRequest.SetWindowGeometry, [
    x,
    y,
    width,
    height,
  ])

export const setMaxSize = (roleId: number, width: number, height: number) =>
  encodeWaylandReq(roleId, InterfaceName.XdgToplevel, XdgToplevelRequest.SetMaxSize, [
    width,
    height,
  ])
export const setMinSize = (roleId: number, width: number, height: number) =>
  encodeWaylandReq(roleId, InterfaceName.XdgToplevel, XdgToplevelRequest.SetMinSize, [
    width,
    height,
  ])

/** Destroys a window's role objects and leaves its surface without a buffer, as GTK does. */
const hideToplevel = (id: number, xdgId: number, roleId: number) => [
  destroyToplevel(roleId),
  destroyXdgSurface(xdgId),
  ...unmap(id),
]
export const hideWindow = hideToplevel(Id.Parent, Id.ParentXdg, Id.ParentRole)
export const hideOther = hideToplevel(Id.Other, Id.OtherXdg, Id.OtherRole)

export const getPopup = (xdgId: number, roleId: number, parentXdg: number) =>
  encodeWaylandReq(xdgId, InterfaceName.XdgSurface, XdgSurfaceRequest.GetPopup, [
    roleId,
    parentXdg,
    Id.Positioner,
  ])

export const createPositioner = wmBase(XdgWmBaseRequest.CreatePositioner, [Id.Positioner])

/** Makes the child surface a popup of that window, by these rules on top of its size. */
export const openPopupBy = (...rules: readonly Uint8Array[]) => [
  createPositioner,
  positioner(XdgPositionerRequest.SetSize, [WIDE, WIDE]),
  positioner(XdgPositionerRequest.SetAnchorRect, [0, 0, 1, 1]),
  ...rules,
  getXdgSurface(Id.ChildXdg, Id.Child),
  getPopup(Id.ChildXdg, Id.ChildRole, Id.ParentXdg),
  commit(Id.Child),
]
export const openPopup = openPopupBy()

export const destroyPopup = (roleId: number) =>
  encodeWaylandReq(roleId, InterfaceName.XdgPopup, XdgPopupRequest.Destroy)
/** Asks for all input until the popup closes. `serial` is of the press that opened it. */
export const grabPopup = (roleId: number, serial: number) =>
  encodeWaylandReq(roleId, InterfaceName.XdgPopup, XdgPopupRequest.Grab, [Id.Seat, serial])

/** Asks for a popup to go where the positioner now says. */
export const repositionPopup = (roleId: number, token: number) =>
  encodeWaylandReq(roleId, InterfaceName.XdgPopup, XdgPopupRequest.Reposition, [
    Id.Positioner,
    token,
  ])

/** Asks for another place for the popup, by how far that is from where it opened. */
export const reposition = (token: number, x: number, y: number) => [
  positioner(XdgPositionerRequest.SetOffset, [x, y]),
  repositionPopup(Id.ChildRole, token),
]

/** Destroys the popup's role objects and its positioner, and leaves its surface without a buffer. */
export const closePopup = [
  destroyPopup(Id.ChildRole),
  destroyXdgSurface(Id.ChildXdg),
  positioner(XdgPositionerRequest.Destroy, []),
  ...unmap(Id.Child),
]

export const ackSerial = (xdgId: number, serial: number) =>
  encodeWaylandReq(xdgId, InterfaceName.XdgSurface, XdgSurfaceRequest.AckConfigure, [serial])

export async function ackConfigure(
  gate: ReadGate,
  xdgId: number,
  client: number = CLIENT,
): Promise<void> {
  const configures = () =>
    gate
      .events(client)
      .filter((e) => e.objectId === xdgId && e.opcode === XdgSurfaceEvent.Configure)
  await gate.waitFor(() => configures().length > 0, 'a configure')
  const serial = configures().at(-1)!.args[0]!
  await gate.send(client, [ackSerial(xdgId, serial)])
}

export const getPointer = encodeWaylandReq(
  Id.Seat,
  InterfaceName.WlSeat,
  WlSeatRequest.GetPointer,
  [Id.Pointer],
)

export const getTouch = encodeWaylandReq(Id.Seat, InterfaceName.WlSeat, WlSeatRequest.GetTouch, [
  Id.Touch,
])

export const bindDataDevices = bindWaylandGlobal(
  7,
  InterfaceName.WlDataDeviceManager,
  3,
  Id.DataDeviceManager,
)
export const getDataDevice = (id: number) =>
  encodeWaylandReq(
    Id.DataDeviceManager,
    InterfaceName.WlDataDeviceManager,
    WlDataDeviceManagerRequest.GetDataDevice,
    [id, Id.Seat],
  )

export const getKeyboard = encodeWaylandReq(
  Id.Seat,
  InterfaceName.WlSeat,
  WlSeatRequest.GetKeyboard,
  [Id.Keyboard],
)

/** Lets the surface take input in this rectangle only. The next commit applies it. */
export const setInputRegion = (
  id: number,
  rect: readonly [x: number, y: number, width: number, height: number],
) => [
  compositor(WlCompositorRequest.CreateRegion, [Id.Region]),
  encodeWaylandReq(Id.Region, InterfaceName.WlRegion, WlRegionRequest.Add, rect.slice()),
  surface(id, WlSurfaceRequest.SetInputRegion, [Id.Region]),
  encodeWaylandReq(Id.Region, InterfaceName.WlRegion, WlRegionRequest.Destroy),
]

export const setCursor = (serial: number, id: number) =>
  encodeWaylandReq(Id.Pointer, InterfaceName.WlPointer, WlPointerRequest.SetCursor, [
    serial,
    id,
    0,
    0,
  ])
