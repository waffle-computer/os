import { NO_CONFIGURE } from '../wm/contract'
import type { WaylandConnection } from './connection'
import {
  commitSurfaceTree,
  dropSurfaceContent,
  endSubsurface,
  heldCallbacks,
  queueSurfaceFrameCallback,
  releaseUpdates,
  showUnreadBuffer,
  type AppliedUpdate,
} from './content-updates'
import type { ProtocolObject } from './objects'
import {
  InterfaceName,
  WaffleWebgpuManagerV1Request,
  WaffleWebgpuSurfaceV1Request,
  WlBufferRequest,
  WlCallbackEvent,
  WlCompositorRequest,
  WlDisplayError,
  WlDisplayRequest,
  WlRegionRequest,
  WlRegistryRequest,
  WlShmPoolRequest,
  WlShmRequest,
  WlSubcompositorError,
  WlSubcompositorRequest,
  WlSubsurfaceRequest,
  WlSurfaceRequest,
  WpFractionalScaleManagerV1Error,
  WpFractionalScaleManagerV1Request,
  WpFractionalScaleV1Event,
  WpFractionalScaleV1Request,
  WpViewportRequest,
  WpViewporterRequest,
} from './protocol/enums'
import { PROTOCOL_INTERFACES } from './protocol/tables'
import { encodeFractionalScale } from './seat-output'
import type { ShmPool } from './shm'
import {
  addSurfaceDamage,
  attachBufferToSurface,
  createSurfaceState,
  createViewport,
  setSurfaceBufferScale,
  setSurfaceBufferTransform,
  setSurfaceOffset,
  setViewportDestination,
  setViewportSource,
  type RegionState,
  type SubsurfaceState,
  type SurfaceBuffer,
  type SurfaceState,
  type ViewportState,
} from './surface'
import {
  childrenOf,
  createSubsurface,
  removeSubsurface,
  reorderSubsurface,
  setSubsurfacePosition,
} from './subsurfaces'
import { BufferKind, type WebGpuBinding } from './webgpu'
import { commitWindowGeometry } from './window-geometry'
import { asInt, asUint, asUntypedNewId, ProtocolError, type DecodedArg } from './wire'
import {
  canHavePopups,
  registerToplevel,
  snapshotPopup,
  snapshotToplevel,
  validateXdgCommitBeforeApply,
  type XdgPopupState,
  type XdgSurfaceState,
  type XdgToplevelState,
} from './xdg'

export function dispatchCoreRequest(
  conn: WaylandConnection,
  obj: ProtocolObject,
  opcode: number,
  args: readonly DecodedArg[],
): boolean {
  switch (obj.iface) {
    case InterfaceName.WlDisplay:
      handleDisplay(conn, obj, opcode, args)
      return true
    case InterfaceName.WlRegistry:
      handleRegistry(conn, obj, opcode, args)
      return true
    case InterfaceName.WlCompositor:
      handleCompositor(conn, obj, opcode, args)
      return true
    case InterfaceName.WlSurface:
      handleSurface(conn, obj as ProtocolObject<SurfaceState>, opcode, args)
      return true
    case InterfaceName.WlRegion:
      handleRegion(conn, obj as ProtocolObject<RegionState>, opcode, args)
      return true
    case InterfaceName.WlSubcompositor:
      handleSubcompositor(conn, obj, opcode, args)
      return true
    case InterfaceName.WlSubsurface:
      handleSubsurface(conn, obj as ProtocolObject<SubsurfaceState>, opcode, args)
      return true
    case InterfaceName.WlShm:
      handleShm(conn, obj, opcode, args)
      return true
    case InterfaceName.WlShmPool:
      handleShmPool(conn, obj as ProtocolObject<ShmPool>, opcode, args)
      return true
    case InterfaceName.WlBuffer:
      handleBuffer(conn, obj as ProtocolObject<SurfaceBuffer>, opcode)
      return true
    case InterfaceName.WaffleWebgpuManagerV1:
      handleWebGpuManager(conn, obj, opcode, args)
      return true
    case InterfaceName.WaffleWebgpuSurfaceV1:
      handleWebGpuSurface(conn, obj as ProtocolObject<WebGpuBinding>, opcode, args)
      return true
    case InterfaceName.WpViewporter:
      handleViewporter(conn, obj, opcode, args)
      return true
    case InterfaceName.WpViewport:
      handleViewport(conn, obj as ProtocolObject<ViewportState>, opcode, args)
      return true
    case InterfaceName.WpFractionalScaleManagerV1:
      handleFractionalScaleManager(conn, obj, opcode, args)
      return true
    case InterfaceName.WpFractionalScaleV1:
      handleFractionalScale(conn, obj as ProtocolObject<SurfaceState>, opcode)
      return true
    default:
      return false
  }
}

function handleDisplay(
  conn: WaylandConnection,
  obj: ProtocolObject,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  if (opcode === WlDisplayRequest.Sync) {
    const cbId = asUint(args[0])
    conn.objects.registerClient(cbId, InterfaceName.WlCallback, 1, null, obj.id)
    conn.sendEvent(cbId, InterfaceName.WlCallback, WlCallbackEvent.Done, [conn.nextSerial()])
    conn.destroyClientObject(cbId)
    return
  }
  if (opcode === WlDisplayRequest.GetRegistry) {
    const regId = asUint(args[0])
    conn.objects.registerClient(regId, InterfaceName.WlRegistry, 1, null, obj.id)
    conn.sendRegistryGlobals(regId)
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown wl_display#${opcode}`)
}

function handleRegistry(
  conn: WaylandConnection,
  obj: ProtocolObject,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  if (opcode !== WlRegistryRequest.Bind) {
    throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown wl_registry#${opcode}`)
  }
  const globalName = asUint(args[0])
  const newId = asUntypedNewId(args[1])
  const global = conn.globals.find((g) => g.name === globalName)
  if (!global) {
    throw new ProtocolError(obj.id, WlDisplayError.InvalidObject, `unknown global ${globalName}`)
  }
  if (newId.interfaceName !== global.iface) {
    throw new ProtocolError(
      obj.id,
      WlDisplayError.InvalidObject,
      `global ${globalName} is ${global.iface}, got ${newId.interfaceName}`,
    )
  }
  const spec = PROTOCOL_INTERFACES[global.iface]
  if (!spec || newId.version === 0 || newId.version > global.version) {
    throw new ProtocolError(
      obj.id,
      WlDisplayError.InvalidMethod,
      `invalid bind version ${newId.version} for ${global.iface} (max ${global.version})`,
    )
  }
  bindGlobalObject(conn, global.iface, newId.id, newId.version, obj.id)
}

function bindGlobalObject(
  conn: WaylandConnection,
  iface: string,
  id: number,
  version: number,
  callerId: number,
): void {
  if (iface === InterfaceName.WlShm) {
    conn.objects.registerClient(id, iface, version, null, callerId)
    conn.sendShmFormats(id)
    return
  }
  if (iface === InterfaceName.WlOutput) {
    const output = { id, version }
    conn.objects.registerClient(id, iface, version, output, callerId)
    conn.outputs.set(id, output)
    conn.sendOutputInfo(output)
    return
  }
  if (iface === InterfaceName.WlSeat) {
    const seat = {
      id,
      version,
      pointers: new Set<number>(),
      keyboards: new Set<number>(),
      touches: new Set<number>(),
    }
    conn.objects.registerClient(id, iface, version, seat, callerId)
    conn.seats.set(id, seat)
    conn.sendSeatInfo(seat)
    return
  }
  if (iface === InterfaceName.XdgWmBase) {
    const wmBase = {
      id,
      version,
      destroyed: false,
      liveSurfaces: 0,
      pendingPings: new Set<number>(),
    }
    conn.objects.registerClient(id, iface, version, wmBase, callerId)
    return
  }
  conn.objects.registerClient(id, iface, version, null, callerId)
}

function handleCompositor(
  conn: WaylandConnection,
  obj: ProtocolObject,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  if (opcode === WlCompositorRequest.CreateSurface) {
    const id = asUint(args[0])
    if (conn.surfaces.size >= conn.quotas.maxSurfacesPerClient) {
      throw new ProtocolError(obj.id, WlDisplayError.NoMemory, 'surface quota exceeded')
    }
    const surface = createSurfaceState(id, conn.nextIncarnation())
    conn.objects.registerClient(id, InterfaceName.WlSurface, obj.version, surface, obj.id)
    conn.surfaces.set(id, surface)
    return
  }
  if (opcode === WlCompositorRequest.CreateRegion) {
    const id = asUint(args[0])
    const region: RegionState = { id, rects: [] }
    conn.objects.registerClient(id, InterfaceName.WlRegion, obj.version, region, obj.id)
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown wl_compositor#${opcode}`)
}

function handleSurface(
  conn: WaylandConnection,
  obj: ProtocolObject<SurfaceState>,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  const surface = obj.data
  if (opcode === WlSurfaceRequest.Destroy) {
    destroySurface(conn, surface)
    return
  }
  if (opcode === WlSurfaceRequest.Attach) {
    const bufId = asUint(args[0])
    const buffer =
      bufId === 0
        ? null
        : conn.objects.require<SurfaceBuffer>(bufId, InterfaceName.WlBuffer, obj.id).data
    attachBufferToSurface(surface, buffer, asInt(args[1]), asInt(args[2]), obj.version, conn.webGpu)
    return
  }
  if (opcode === WlSurfaceRequest.Damage || opcode === WlSurfaceRequest.DamageBuffer) {
    addSurfaceDamage(
      surface,
      asInt(args[0]),
      asInt(args[1]),
      asInt(args[2]),
      asInt(args[3]),
      opcode === WlSurfaceRequest.DamageBuffer,
    )
    return
  }
  if (opcode === WlSurfaceRequest.Frame) {
    const cbId = asUint(args[0])
    conn.objects.registerClient(cbId, InterfaceName.WlCallback, 1, null, obj.id)
    queueSurfaceFrameCallback(surface, cbId, conn.quotas.maxFrameCallbacksPerSurface)
    return
  }
  if (opcode === WlSurfaceRequest.SetOpaqueRegion) {
    const regId = asUint(args[0])
    const region =
      regId === 0
        ? null
        : conn.objects.require<RegionState>(regId, InterfaceName.WlRegion, obj.id).data
    surface.pending.opaqueRegionChanged = true
    surface.pending.opaqueRegion = region ? region.rects.slice() : null
    return
  }
  if (opcode === WlSurfaceRequest.SetInputRegion) {
    const regId = asUint(args[0])
    const region =
      regId === 0
        ? null
        : conn.objects.require<RegionState>(regId, InterfaceName.WlRegion, obj.id).data
    surface.pending.inputRegionChanged = true
    surface.pending.inputRegion = region ? region.rects.slice() : null
    return
  }
  if (opcode === WlSurfaceRequest.Commit) {
    commitSurface(conn, surface)
    return
  }
  if (opcode === WlSurfaceRequest.SetBufferTransform) {
    setSurfaceBufferTransform(surface, asInt(args[0]))
    return
  }
  if (opcode === WlSurfaceRequest.SetBufferScale) {
    setSurfaceBufferScale(surface, asInt(args[0]))
    return
  }
  if (opcode === WlSurfaceRequest.Offset) {
    setSurfaceOffset(surface, asInt(args[0]), asInt(args[1]))
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown wl_surface#${opcode}`)
}

function destroySurface(conn: WaylandConnection, surface: SurfaceState): void {
  const { subsurface } = surface
  const xdgSurface = conn.xdgSurfacesBySurface.get(surface.id)
  if (xdgSurface) conn.dismissPopupsOn(xdgSurface)
  for (const child of childrenOf(surface)) endRole(conn, child)
  conn.retireCallbacks(heldCallbacks(surface))
  dropSurfaceContent(conn, surface)
  // A WebGPU frame that the page never heard of has handed its callbacks back.
  conn.retireCallbacks(surface.committedFrameCallbacks)
  if (subsurface) {
    removeSubsurface(subsurface)
    reportRemoved(conn, subsurface)
  }
  surface.destroyed = true
  const gpuBinding = conn.webGpu.getBindingForSurface(surface.id)
  if (gpuBinding) conn.webGpu.revokeBinding(gpuBinding.bindingKey)
  conn.surfaces.delete(surface.id)
  conn.xdgSurfacesBySurface.delete(surface.id)
  conn.dropFocus(surface.id)
  conn.pointerConstraints.surfaceDestroyed(surface.id)
  conn.retireSurface(surface)
  conn.destroyClientObject(surface.id)
}

/** Takes a subsurface off the page, and applies what its surface had waiting for the parent. */
function endRole(conn: WaylandConnection, sub: SubsurfaceState): void {
  reportRemoved(conn, sub)
  endSubsurface(conn, sub, (applied) => reportApplied(conn, applied))
}

function reportRemoved(conn: WaylandConnection, { surface, link }: SubsurfaceState): void {
  conn.sink.onSubsurfaceRemoved?.(conn.connectionGen, {
    surfaceId: surface.id,
    incarnation: surface.incarnation,
    link,
  })
}

/** Reports an update that some other request than `wl_surface.commit` applied. */
function reportApplied(conn: WaylandConnection, events: AppliedUpdate): void {
  if (events.length === 0) return
  conn.sink.onSurfaceCommitted?.(events)
  conn.pointerConstraints.updatesApplied(events.map((event) => event.surfaceId))
}

function commitSurface(conn: WaylandConnection, surface: SurfaceState): void {
  const xdgSurface = conn.xdgSurfacesBySurface.get(surface.id)
  conn.webGpu.discardRevokedAttachment(surface.pending)
  let needsInitialConfigure = false
  let willUnmap = false
  if (xdgSurface && !xdgSurface.destroyed) {
    const result = validateXdgCommitBeforeApply(xdgSurface)
    needsInitialConfigure = result.needsInitialConfigure
    willUnmap = result.willUnmap
    if (willUnmap) conn.dismissPopupsOn(xdgSurface)
  }

  const events = commitSurfaceTree(conn, surface)
  const root = events[0]
  if (root && xdgSurface) {
    const isCut = commitWindowGeometry(xdgSurface)
    root.windowGeometry = xdgSurface.setGeometry
    // A window larger than what the client has drawn is about a frame that is still to come.
    if (root.bufferChanged || !isCut) xdgSurface.answered = xdgSurface.accepted
    root.answers = xdgSurface.answered
    root.popupGeometry = xdgSurface.popup?.accepted ?? null
  }
  if (events.length > 0) conn.sink.onSurfaceCommitted?.(events)
  if (xdgSurface?.toplevel) commitSizeLimits(conn, xdgSurface.toplevel)
  conn.pointerConstraints.surfaceCommitted(
    surface.id,
    Array.from(events, (event) => event.surfaceId),
  )

  if (xdgSurface && !xdgSurface.destroyed) {
    notifyXdgCommitOutcome(conn, xdgSurface, needsInitialConfigure, willUnmap)
  }
}

function commitSizeLimits(conn: WaylandConnection, toplevel: XdgToplevelState): void {
  if (toplevel.limits === toplevel.requestedLimits) return
  toplevel.limits = toplevel.requestedLimits
  conn.sink.onToplevelUpdated?.(snapshotToplevel(conn.connectionGen, toplevel))
}

function notifyXdgCommitOutcome(
  conn: WaylandConnection,
  xdgSurface: XdgSurfaceState,
  needsInitialConfigure: boolean,
  willUnmap: boolean,
): void {
  if (willUnmap) {
    if (xdgSurface.toplevel) {
      xdgSurface.toplevel.incarnation = conn.nextIncarnation()
      conn.sink.onToplevelUnmapped?.(conn.connectionGen, xdgSurface.toplevel.id)
    }
    if (xdgSurface.popup) {
      xdgSurface.popup.incarnation = conn.nextIncarnation()
      conn.sink.onPopupUnmapped?.(conn.connectionGen, xdgSurface.popup.id)
    }
    conn.retireSurface(xdgSurface.surface)
    return
  }
  if (needsInitialConfigure) {
    if (xdgSurface.toplevel) {
      conn.sink.onToplevelRegistered?.(registerToplevel(conn.connectionGen, xdgSurface.toplevel))
      conn.sendToplevelConfigure(xdgSurface.toplevel, 0, 0, [], NO_CONFIGURE)
    }
    if (xdgSurface.popup) openPopup(conn, xdgSurface.popup)
  }
}

function openPopup(conn: WaylandConnection, popup: XdgPopupState): void {
  // The client may open a submenu before it hears that the menu is gone.
  if (!canHavePopups(popup.parent)) {
    conn.dismissPopup(popup)
    return
  }
  conn.sink.onPopupRegistered?.(snapshotPopup(conn.connectionGen, popup))
  conn.requestPopupPlacement(popup)
}

function handleRegion(
  conn: WaylandConnection,
  obj: ProtocolObject<RegionState>,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  if (opcode === WlRegionRequest.Destroy) {
    conn.destroyClientObject(obj.id)
    return
  }
  if (opcode === WlRegionRequest.Add) {
    obj.data.rects.push({
      x: asInt(args[0]),
      y: asInt(args[1]),
      width: asInt(args[2]),
      height: asInt(args[3]),
    })
    return
  }
  if (opcode === WlRegionRequest.Subtract) {
    // Region subtraction is approximated conservatively by clearing full overlap.
    const rx = asInt(args[0])
    const ry = asInt(args[1])
    const rw = asInt(args[2])
    const rh = asInt(args[3])
    obj.data.rects = obj.data.rects.filter(
      (r) => !(r.x >= rx && r.y >= ry && r.x + r.width <= rx + rw && r.y + r.height <= ry + rh),
    )
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown wl_region#${opcode}`)
}

function handleSubcompositor(
  conn: WaylandConnection,
  obj: ProtocolObject,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  if (opcode === WlSubcompositorRequest.Destroy) {
    conn.destroyClientObject(obj.id)
    return
  }
  if (opcode === WlSubcompositorRequest.GetSubsurface) {
    const subId = asUint(args[0])
    const surface = conn.objects.require<SurfaceState>(
      asUint(args[1]),
      InterfaceName.WlSurface,
      obj.id,
    ).data
    const parent = conn.objects.require<SurfaceState>(
      asUint(args[2]),
      InterfaceName.WlSurface,
      obj.id,
    ).data
    conn.requireNoXdgSurface(surface, obj.id, WlSubcompositorError.BadSurface)
    const sub = createSubsurface(subId, surface, parent, obj.id, conn.nextIncarnation())
    conn.objects.registerClient(subId, InterfaceName.WlSubsurface, obj.version, sub, obj.id)
    reportApplied(conn, showUnreadBuffer(conn, surface))
    return
  }
  throw new ProtocolError(
    obj.id,
    WlDisplayError.InvalidMethod,
    `unknown wl_subcompositor#${opcode}`,
  )
}

function handleSubsurface(
  conn: WaylandConnection,
  obj: ProtocolObject<SubsurfaceState>,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  const sub = obj.data
  if (opcode === WlSubsurfaceRequest.Destroy) {
    if (!sub.destroyed) endRole(conn, sub)
    conn.pointerConstraints.subsurfaceDestroyed()
    conn.destroyClientObject(sub.id)
    return
  }
  if (opcode === WlSubsurfaceRequest.SetPosition) {
    setSubsurfacePosition(sub, asInt(args[0]), asInt(args[1]))
    return
  }
  if (opcode === WlSubsurfaceRequest.PlaceAbove || opcode === WlSubsurfaceRequest.PlaceBelow) {
    const sibling = conn.objects.require<SurfaceState>(
      asUint(args[0]),
      InterfaceName.WlSurface,
      obj.id,
    ).data
    reorderSubsurface(sub, sibling, opcode === WlSubsurfaceRequest.PlaceAbove)
    return
  }
  if (opcode === WlSubsurfaceRequest.SetSync) {
    sub.synchronized = true
    return
  }
  if (opcode === WlSubsurfaceRequest.SetDesync) {
    sub.synchronized = false
    if (sub.destroyed) return
    releaseUpdates(conn, sub.surface, (applied) => reportApplied(conn, applied))
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown wl_subsurface#${opcode}`)
}

function handleShm(
  conn: WaylandConnection,
  obj: ProtocolObject,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  if (opcode === WlShmRequest.Release) {
    conn.destroyClientObject(obj.id)
    return
  }
  if (opcode === WlShmRequest.CreatePool) {
    const poolId = asUint(args[0])
    const fdHandle = asUint(args[1])
    const size = asInt(args[2])
    const pool = conn.shm.createPool(poolId, fdHandle, size, obj.id)
    try {
      conn.objects.registerClient(poolId, InterfaceName.WlShmPool, obj.version, pool, obj.id)
    } catch (err) {
      conn.shm.destroyPool(pool)
      throw err
    }
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown wl_shm#${opcode}`)
}

function requireBufferCapacity(conn: WaylandConnection, caller: number): void {
  if (conn.shm.bufferCount + conn.webGpu.bufferCount >= conn.quotas.maxBuffersPerClient) {
    throw new ProtocolError(caller, WlDisplayError.NoMemory, 'Buffer quota exceeded')
  }
}

function handleShmPool(
  conn: WaylandConnection,
  obj: ProtocolObject<ShmPool>,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  const pool = obj.data
  if (opcode === WlShmPoolRequest.Destroy) {
    conn.shm.destroyPool(pool)
    conn.destroyClientObject(pool.id)
    return
  }
  if (opcode === WlShmPoolRequest.Resize) {
    conn.shm.resizePool(pool, asInt(args[0]))
    return
  }
  if (opcode === WlShmPoolRequest.CreateBuffer) {
    requireBufferCapacity(conn, obj.id)
    const bufId = asUint(args[0])
    const buffer = conn.shm.createBuffer(
      bufId,
      pool,
      asInt(args[1]),
      asInt(args[2]),
      asInt(args[3]),
      asInt(args[4]),
      asUint(args[5]),
    )
    try {
      conn.objects.registerClient(bufId, InterfaceName.WlBuffer, 1, buffer, obj.id)
    } catch (err) {
      conn.shm.destroyBuffer(buffer)
      throw err
    }
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown wl_shm_pool#${opcode}`)
}

function handleBuffer(
  conn: WaylandConnection,
  obj: ProtocolObject<SurfaceBuffer>,
  opcode: number,
): void {
  if (opcode === WlBufferRequest.Destroy) {
    if (obj.data.kind === BufferKind.WebGpu) {
      conn.webGpu.destroyBuffer(obj.data)
    } else {
      conn.shm.destroyBuffer(obj.data)
    }
    conn.destroyClientObject(obj.id)
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown wl_buffer#${opcode}`)
}

function handleWebGpuManager(
  conn: WaylandConnection,
  obj: ProtocolObject,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  if (opcode === WaffleWebgpuManagerV1Request.Destroy) {
    conn.destroyClientObject(obj.id)
    return
  }
  if (opcode === WaffleWebgpuManagerV1Request.GetSurface) {
    const bindingObjId = asUint(args[0])
    const surface = conn.objects.require<SurfaceState>(
      asUint(args[1]),
      InterfaceName.WlSurface,
      obj.id,
    ).data
    const binding = conn.webGpu.createBinding(bindingObjId, surface, obj.id)
    try {
      conn.objects.registerClient(
        bindingObjId,
        InterfaceName.WaffleWebgpuSurfaceV1,
        obj.version,
        binding,
        obj.id,
      )
    } catch (err) {
      conn.webGpu.destroyBinding(binding)
      throw err
    }
    return
  }
  throw new ProtocolError(
    obj.id,
    WlDisplayError.InvalidMethod,
    `unknown waffle_webgpu_manager_v1#${opcode}`,
  )
}

function handleWebGpuSurface(
  conn: WaylandConnection,
  obj: ProtocolObject<WebGpuBinding>,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  const binding = obj.data
  if (opcode === WaffleWebgpuSurfaceV1Request.Destroy) {
    conn.webGpu.destroyBinding(binding)
    conn.destroyClientObject(obj.id)
    return
  }
  if (opcode === WaffleWebgpuSurfaceV1Request.RedeemTicket) {
    requireBufferCapacity(conn, obj.id)
    const bufferId = asUint(args[0])
    const buffer = conn.webGpu.redeemTicket(
      bufferId,
      binding,
      asUint(args[1]),
      asUint(args[2]),
      asUint(args[3]),
      asUint(args[4]),
    )
    try {
      conn.objects.registerClient(bufferId, InterfaceName.WlBuffer, 1, buffer, obj.id)
    } catch (err) {
      conn.webGpu.destroyBuffer(buffer)
      throw err
    }
    return
  }
  if (opcode === WaffleWebgpuSurfaceV1Request.AbandonTicket) {
    conn.webGpu.abandonExplicitTicket(binding, asUint(args[0]), asUint(args[1]))
    return
  }
  throw new ProtocolError(
    obj.id,
    WlDisplayError.InvalidMethod,
    `unknown waffle_webgpu_surface_v1#${opcode}`,
  )
}

function handleViewporter(
  conn: WaylandConnection,
  obj: ProtocolObject,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  if (opcode === WpViewporterRequest.Destroy) {
    conn.destroyClientObject(obj.id)
    return
  }
  if (opcode === WpViewporterRequest.GetViewport) {
    const vpId = asUint(args[0])
    const surface = conn.objects.require<SurfaceState>(
      asUint(args[1]),
      InterfaceName.WlSurface,
      obj.id,
    ).data
    const vp = createViewport(vpId, surface, obj.id)
    conn.objects.registerClient(vpId, InterfaceName.WpViewport, obj.version, vp, obj.id)
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown wp_viewporter#${opcode}`)
}

function handleViewport(
  conn: WaylandConnection,
  obj: ProtocolObject<ViewportState>,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  const vp = obj.data
  if (opcode === WpViewportRequest.Destroy) {
    vp.destroyed = true
    vp.surface.viewport = null
    conn.destroyClientObject(vp.id)
    return
  }
  if (opcode === WpViewportRequest.SetSource) {
    setViewportSource(vp, asInt(args[0]), asInt(args[1]), asInt(args[2]), asInt(args[3]))
    return
  }
  if (opcode === WpViewportRequest.SetDestination) {
    setViewportDestination(vp, asInt(args[0]), asInt(args[1]))
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown wp_viewport#${opcode}`)
}

function handleFractionalScaleManager(
  conn: WaylandConnection,
  obj: ProtocolObject,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  if (opcode === WpFractionalScaleManagerV1Request.Destroy) {
    conn.destroyClientObject(obj.id)
    return
  }
  if (opcode === WpFractionalScaleManagerV1Request.GetFractionalScale) {
    const scaleId = asUint(args[0])
    const surface = conn.objects.require<SurfaceState>(
      asUint(args[1]),
      InterfaceName.WlSurface,
      obj.id,
    ).data
    if (surface.fractionalScaleId !== null) {
      throw new ProtocolError(
        obj.id,
        WpFractionalScaleManagerV1Error.FractionalScaleExists,
        `surface ${surface.id} already has wp_fractional_scale_v1`,
      )
    }
    surface.fractionalScaleId = scaleId
    conn.objects.registerClient(
      scaleId,
      InterfaceName.WpFractionalScaleV1,
      obj.version,
      surface,
      obj.id,
    )
    const scale120 = encodeFractionalScale(conn.outputConfig.scale)
    conn.sendEvent(
      scaleId,
      InterfaceName.WpFractionalScaleV1,
      WpFractionalScaleV1Event.PreferredScale,
      [scale120],
    )
    return
  }
  throw new ProtocolError(
    obj.id,
    WlDisplayError.InvalidMethod,
    `unknown wp_fractional_scale_manager_v1#${opcode}`,
  )
}

function handleFractionalScale(
  conn: WaylandConnection,
  obj: ProtocolObject<SurfaceState>,
  opcode: number,
): void {
  if (opcode === WpFractionalScaleV1Request.Destroy) {
    if (obj.data.fractionalScaleId === obj.id) {
      obj.data.fractionalScaleId = null
    }
    conn.destroyClientObject(obj.id)
    return
  }
  throw new ProtocolError(
    obj.id,
    WlDisplayError.InvalidMethod,
    `unknown wp_fractional_scale_v1#${opcode}`,
  )
}
