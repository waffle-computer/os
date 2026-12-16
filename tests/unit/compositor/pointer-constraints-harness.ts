import { expect } from 'bun:test'
import {
  InterfaceName,
  PointerLockOutcome,
  WaylandServer,
  WlCompositorRequest,
  WlDisplayEvent,
  WlDisplayRequest,
  WlRegionRequest,
  WlRegistryEvent,
  WlSeatRequest,
  WlShmFormat,
  WlShmPoolRequest,
  WlShmRequest,
  WlSubcompositorRequest,
  WlSubsurfaceRequest,
  WlSurfaceRequest,
  XdgSurfaceEvent,
  XdgSurfaceRequest,
  XdgWmBaseRequest,
  ZwpLockedPointerV1Event,
  ZwpPointerConstraintsV1Lifetime,
  ZwpPointerConstraintsV1Request,
  type CompositorQuotas,
  type PointerLockTarget,
} from '../../../src/compositor'
import {
  bindWaylandGlobal,
  decodeWaylandEvents,
  encodeWaylandReq,
  RecordingTransport,
} from '../../wayland-helpers'

export const Id = {
  Display: 1,
  Registry: 2,
  Compositor: 3,
  Seat: 4,
  Constraints: 5,
  RelativeManager: 6,
  Shm: 7,
  Pool: 8,
  Buffer: 9,
  Surface: 10,
  Pointer: 11,
  Region: 12,
  Region2: 13,
  Parent: 15,
  Subcompositor: 16,
  Subsurface: 17,
  Buffer2: 18,
  Locked: 20,
  Confined: 21,
  Relative: 22,
  Relative2: 23,
  Locked2: 24,
  WmBase: 30,
  XdgSurface: 31,
  Toplevel: 32,
  Positioner: 33,
  PopupSurface: 34,
  PopupXdgSurface: 35,
  Popup: 36,
} as const

export const Global = {
  Compositor: 1,
  Subcompositor: 2,
  Shm: 3,
  WmBase: 4,
  Seat: 6,
  RelativeManager: 13,
  Constraints: 14,
} as const

const SEAT_VERSION = 7
const BUFFER_SIZE = 64
const BYTES_PER_PIXEL = 4
const FAKE_POOL_FD = 99
export const BUTTON_LEFT = 0x110
export const UINT32_RANGE = 2 ** 32

const IFACES: Readonly<Record<number, string>> = {
  [Id.Display]: InterfaceName.WlDisplay,
  [Id.Registry]: InterfaceName.WlRegistry,
  [Id.Seat]: InterfaceName.WlSeat,
  [Id.Shm]: InterfaceName.WlShm,
  [Id.Buffer]: InterfaceName.WlBuffer,
  [Id.Buffer2]: InterfaceName.WlBuffer,
  [Id.Pointer]: InterfaceName.WlPointer,
  [Id.Locked]: InterfaceName.ZwpLockedPointerV1,
  [Id.Locked2]: InterfaceName.ZwpLockedPointerV1,
  [Id.Confined]: InterfaceName.ZwpConfinedPointerV1,
  [Id.Relative]: InterfaceName.ZwpRelativePointerV1,
  [Id.Relative2]: InterfaceName.ZwpRelativePointerV1,
  [Id.WmBase]: InterfaceName.XdgWmBase,
  [Id.XdgSurface]: InterfaceName.XdgSurface,
  [Id.Toplevel]: InterfaceName.XdgToplevel,
  [Id.PopupXdgSurface]: InterfaceName.XdgSurface,
  [Id.Popup]: InterfaceName.XdgPopup,
}

export interface SetupOptions {
  readonly quotas?: Partial<CompositorQuotas>
  /** Attach a buffer to the test surface so constraints can activate. Default `true`. */
  readonly mapped?: boolean
}

export function setup({ quotas = {}, mapped = true }: SetupOptions = {}) {
  const requests: PointerLockTarget[] = []
  const cancels: number[] = []
  const server = new WaylandServer({
    quotas,
    sink: {
      closeFd: () => {},
      onPointerLockRequested: (target) => requests.push(target),
      onPointerLockCancelled: (_gen, token) => cancels.push(token),
    },
  })
  const transport = new RecordingTransport()
  const conn = server.accept(transport)
  const send = (...messages: Uint8Array[]) => {
    for (const message of messages) conn.feed(message)
    server.dispatchTurn()
  }
  send(
    encodeWaylandReq(Id.Display, InterfaceName.WlDisplay, WlDisplayRequest.GetRegistry, [
      Id.Registry,
    ]),
    bindWaylandGlobal(Global.Compositor, InterfaceName.WlCompositor, 6, Id.Compositor),
    bindWaylandGlobal(Global.Seat, InterfaceName.WlSeat, SEAT_VERSION, Id.Seat),
    bindWaylandGlobal(Global.Shm, InterfaceName.WlShm, 1, Id.Shm),
    bindWaylandGlobal(Global.Constraints, InterfaceName.ZwpPointerConstraintsV1, 1, Id.Constraints),
    bindWaylandGlobal(
      Global.RelativeManager,
      InterfaceName.ZwpRelativePointerManagerV1,
      1,
      Id.RelativeManager,
    ),
    encodeWaylandReq(Id.Compositor, InterfaceName.WlCompositor, WlCompositorRequest.CreateSurface, [
      Id.Surface,
    ]),
    encodeWaylandReq(Id.Seat, InterfaceName.WlSeat, WlSeatRequest.GetPointer, [Id.Pointer]),
  )
  const registry = decodeWaylandEvents(transport.drainBytes(), IFACES).filter(
    (e) => e.objectId === Id.Registry && e.opcode === WlRegistryEvent.Global,
  )
  const events = () => decodeWaylandEvents(transport.drainBytes(), IFACES)
  const focus = (x = 5, y = 5) => {
    conn.sendKeyboardEnter(Id.Surface, [])
    conn.sendPointerEnter(Id.Surface, x, y)
  }
  /** Attaches a fresh SHM buffer to the test surface and commits it. */
  const map = () => {
    conn.feed(
      encodeWaylandReq(Id.Shm, InterfaceName.WlShm, WlShmRequest.CreatePool, [
        Id.Pool,
        0,
        BUFFER_SIZE * BUFFER_SIZE * BYTES_PER_PIXEL,
      ]),
      [FAKE_POOL_FD],
    )
    send(
      encodeWaylandReq(Id.Pool, InterfaceName.WlShmPool, WlShmPoolRequest.CreateBuffer, [
        Id.Buffer,
        0,
        BUFFER_SIZE,
        BUFFER_SIZE,
        BUFFER_SIZE * BYTES_PER_PIXEL,
        WlShmFormat.Xrgb8888,
      ]),
      encodeWaylandReq(Id.Surface, InterfaceName.WlSurface, WlSurfaceRequest.Attach, [
        Id.Buffer,
        0,
        0,
      ]),
      commit(),
    )
    events()
  }
  if (mapped) map()
  return { server, conn, transport, requests, cancels, send, events, focus, map, registry }
}

export type Harness = ReturnType<typeof setup>

/**
 * Maps a parent surface with a second buffer from the test pool and makes the (already mapped)
 * test surface its subsurface. New subsurfaces start synchronized.
 */
export function makeSubsurface(h: Harness, synchronized: boolean): void {
  h.send(
    bindWaylandGlobal(Global.Subcompositor, InterfaceName.WlSubcompositor, 1, Id.Subcompositor),
    encodeWaylandReq(Id.Compositor, InterfaceName.WlCompositor, WlCompositorRequest.CreateSurface, [
      Id.Parent,
    ]),
    encodeWaylandReq(Id.Pool, InterfaceName.WlShmPool, WlShmPoolRequest.CreateBuffer, [
      Id.Buffer2,
      0,
      BUFFER_SIZE,
      BUFFER_SIZE,
      BUFFER_SIZE * BYTES_PER_PIXEL,
      WlShmFormat.Xrgb8888,
    ]),
    parentRequest(WlSurfaceRequest.Attach, [Id.Buffer2, 0, 0]),
    parentRequest(WlSurfaceRequest.Commit),
    encodeWaylandReq(
      Id.Subcompositor,
      InterfaceName.WlSubcompositor,
      WlSubcompositorRequest.GetSubsurface,
      [Id.Subsurface, Id.Surface, Id.Parent],
    ),
  )
  if (!synchronized) {
    h.send(
      encodeWaylandReq(Id.Subsurface, InterfaceName.WlSubsurface, WlSubsurfaceRequest.SetDesync),
    )
  }
  h.events()
}

export const parentRequest = (opcode: number, args: number[] = []) =>
  encodeWaylandReq(Id.Parent, InterfaceName.WlSurface, opcode, args)

/** Gives the test surface an xdg_toplevel role and acknowledges its first configure. */
export function makeToplevel(h: Harness): void {
  h.send(
    bindWaylandGlobal(Global.WmBase, InterfaceName.XdgWmBase, 6, Id.WmBase),
    encodeWaylandReq(Id.WmBase, InterfaceName.XdgWmBase, XdgWmBaseRequest.GetXdgSurface, [
      Id.XdgSurface,
      Id.Surface,
    ]),
    encodeWaylandReq(Id.XdgSurface, InterfaceName.XdgSurface, XdgSurfaceRequest.GetToplevel, [
      Id.Toplevel,
    ]),
    commit(),
  )
  const configure = h
    .events()
    .find((e) => e.objectId === Id.XdgSurface && e.opcode === XdgSurfaceEvent.Configure)
  h.send(
    encodeWaylandReq(Id.XdgSurface, InterfaceName.XdgSurface, XdgSurfaceRequest.AckConfigure, [
      configure!.args[0] as number,
    ]),
  )
}

export type ConstraintKindName = 'lock' | 'confine'

export function constrain(
  kind: ConstraintKindName,
  lifetime: number,
  region = 0,
  id: number = kind === 'lock' ? Id.Locked : Id.Confined,
) {
  const opcode =
    kind === 'lock'
      ? ZwpPointerConstraintsV1Request.LockPointer
      : ZwpPointerConstraintsV1Request.ConfinePointer
  return encodeWaylandReq(Id.Constraints, InterfaceName.ZwpPointerConstraintsV1, opcode, [
    id,
    Id.Surface,
    Id.Pointer,
    region,
    lifetime,
  ])
}

export function region(
  x: number,
  y: number,
  width: number,
  height: number,
  id: number = Id.Region,
): Uint8Array[] {
  return [
    encodeWaylandReq(Id.Compositor, InterfaceName.WlCompositor, WlCompositorRequest.CreateRegion, [
      id,
    ]),
    encodeWaylandReq(id, InterfaceName.WlRegion, WlRegionRequest.Add, [x, y, width, height]),
  ]
}

export const commit = () =>
  encodeWaylandReq(Id.Surface, InterfaceName.WlSurface, WlSurfaceRequest.Commit)

/** Focuses the surface and takes a persistent lock that the page has granted. */
export function activeLock(h: Harness): number {
  h.focus()
  h.send(constrain('lock', ZwpPointerConstraintsV1Lifetime.Persistent))
  const token = h.requests.at(-1)!.token
  h.conn.pointerConstraints.lockOutcome(token, PointerLockOutcome.Locked)
  return token
}

export function eventPairs(h: Harness): [number, number][] {
  return h.events().map((e) => [e.objectId, e.opcode])
}

export function expectUnlockedAfterCancel(h: Harness, tokens: number[]) {
  expect(h.cancels).toEqual(tokens)
  expect(eventPairs(h)).toContainEqual([Id.Locked, ZwpLockedPointerV1Event.Unlocked])
}

export function protocolError(events: ReturnType<Harness['events']>) {
  return events.find((e) => e.objectId === Id.Display && e.opcode === WlDisplayEvent.Error)?.args
}
