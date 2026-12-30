import { WindowStateKey, type WindowStateKeyValue } from '../wm/core'
import type { WaylandConnection } from './connection'
import type { ProtocolObject } from './objects'
import {
  InterfaceName,
  WlDataDeviceManagerRequest,
  WlDataDeviceRequest,
  WlDataOfferRequest,
  WlDataSourceRequest,
  WlDisplayError,
  WlKeyboardRequest,
  WlOutputRequest,
  WlPointerError,
  WlPointerRequest,
  WlSeatRequest,
  WlTouchRequest,
  XdgPopupRequest,
  XdgPositionerRequest,
  XdgSurfaceRequest,
  XdgToplevelRequest,
  XdgWmBaseError,
  XdgWmBaseRequest,
  ZxdgDecorationManagerV1Request,
  ZxdgToplevelDecorationV1Mode,
  ZxdgToplevelDecorationV1Request,
} from './protocol/enums'
import {
  hasValidInputSerial,
  setDataSourceActions,
  type BoundOutput,
  type BoundSeat,
  type DataDeviceState,
  type DataOfferState,
  type DataSourceState,
} from './seat-output'
import { NO_RULES } from './popup-placement'
import { handleTextInput, handleTextInputManager, type TextInputState } from './text-input'
import { assignSurfaceRole, SurfaceRole, type SurfaceState } from './surface'
import { windowGeometry } from './window-geometry'
import { asInt, asNullableString, asString, asUint, ProtocolError, type DecodedArg } from './wire'
import {
  ackXdgConfigure,
  createXdgPopup,
  createXdgSurface,
  createXdgToplevel,
  destroyXdgPopup,
  destroyXdgSurface,
  destroyXdgToplevel,
  destroyXdgWmBase,
  holdToplevelStateRequest,
  requireCompleteRules,
  setPositionerAnchorRect,
  setPositionerSize,
  setToplevelParent,
  setXdgWindowGeometry,
  snapshotPopup,
  snapshotToplevel,
  type XdgPopupState,
  type XdgPositionerState,
  type XdgSurfaceState,
  type XdgToplevelState,
  type XdgWmBaseState,
} from './xdg'

/** `xdg_toplevel` state requests as (state, requested value); there is no `unset_minimized`. */
const TOPLEVEL_STATE_REQUESTS: ReadonlyMap<number, readonly [WindowStateKeyValue, boolean]> =
  new Map([
    [XdgToplevelRequest.SetMaximized, [WindowStateKey.Maximized, true]],
    [XdgToplevelRequest.UnsetMaximized, [WindowStateKey.Maximized, false]],
    [XdgToplevelRequest.SetFullscreen, [WindowStateKey.Fullscreen, true]],
    [XdgToplevelRequest.UnsetFullscreen, [WindowStateKey.Fullscreen, false]],
    [XdgToplevelRequest.SetMinimized, [WindowStateKey.Minimized, true]],
  ])

export function dispatchShellRequest(
  conn: WaylandConnection,
  obj: ProtocolObject,
  opcode: number,
  args: readonly DecodedArg[],
): boolean {
  switch (obj.iface) {
    case InterfaceName.XdgWmBase:
      handleXdgWmBase(conn, obj as ProtocolObject<XdgWmBaseState>, opcode, args)
      return true
    case InterfaceName.XdgPositioner:
      handleXdgPositioner(conn, obj as ProtocolObject<XdgPositionerState>, opcode, args)
      return true
    case InterfaceName.XdgSurface:
      handleXdgSurface(conn, obj as ProtocolObject<XdgSurfaceState>, opcode, args)
      return true
    case InterfaceName.XdgToplevel:
      handleXdgToplevel(conn, obj as ProtocolObject<XdgToplevelState>, opcode, args)
      return true
    case InterfaceName.XdgPopup:
      handleXdgPopup(conn, obj as ProtocolObject<XdgPopupState>, opcode, args)
      return true
    case InterfaceName.WlOutput:
      handleOutput(conn, obj as ProtocolObject<BoundOutput>, opcode)
      return true
    case InterfaceName.WlSeat:
      handleSeat(conn, obj as ProtocolObject<BoundSeat>, opcode, args)
      return true
    case InterfaceName.WlPointer:
      handlePointer(conn, obj as ProtocolObject<BoundSeat>, opcode, args)
      return true
    case InterfaceName.WlKeyboard:
      handleKeyboard(conn, obj as ProtocolObject<BoundSeat>, opcode)
      return true
    case InterfaceName.WlTouch:
      handleTouch(conn, obj as ProtocolObject<BoundSeat>, opcode)
      return true
    case InterfaceName.WlDataDeviceManager:
      handleDataDeviceManager(conn, obj, opcode, args)
      return true
    case InterfaceName.WlDataSource:
      handleDataSource(conn, obj as ProtocolObject<DataSourceState>, opcode, args)
      return true
    case InterfaceName.WlDataOffer:
      handleDataOffer(conn, obj as ProtocolObject<DataOfferState>, opcode, args)
      return true
    case InterfaceName.WlDataDevice:
      handleDataDevice(conn, obj as ProtocolObject<DataDeviceState>, opcode, args)
      return true
    case InterfaceName.ZxdgDecorationManagerV1:
      handleDecorationManager(conn, obj, opcode, args)
      return true
    case InterfaceName.ZxdgToplevelDecorationV1:
      handleToplevelDecoration(conn, obj as ProtocolObject<{ mode: number }>, opcode, args)
      return true
    case InterfaceName.ZwpTextInputManagerV3:
      handleTextInputManager(conn, obj, opcode, args)
      return true
    case InterfaceName.ZwpTextInputV3:
      handleTextInput(conn, obj as ProtocolObject<TextInputState>, opcode, args)
      return true
    default:
      return false
  }
}

function handleXdgWmBase(
  conn: WaylandConnection,
  obj: ProtocolObject<XdgWmBaseState>,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  const wmBase = obj.data
  if (opcode === XdgWmBaseRequest.Destroy) {
    destroyXdgWmBase(wmBase)
    conn.destroyClientObject(obj.id)
    return
  }
  if (opcode === XdgWmBaseRequest.CreatePositioner) {
    const id = asUint(args[0])
    const pos: XdgPositionerState = { id, rules: NO_RULES }
    conn.objects.registerClient(id, InterfaceName.XdgPositioner, obj.version, pos, obj.id)
    return
  }
  if (opcode === XdgWmBaseRequest.GetXdgSurface) {
    const xdgId = asUint(args[0])
    const surface = conn.objects.require<SurfaceState>(
      asUint(args[1]),
      InterfaceName.WlSurface,
      obj.id,
    ).data
    const hasXdgSurface = conn.xdgSurfacesBySurface.has(surface.id)
    const xdgSurface = createXdgSurface(xdgId, wmBase, surface, hasXdgSurface)
    try {
      conn.objects.registerClient(xdgId, InterfaceName.XdgSurface, obj.version, xdgSurface, obj.id)
      conn.xdgSurfacesBySurface.set(surface.id, xdgSurface)
    } catch (err) {
      if (wmBase.liveSurfaces > 0) wmBase.liveSurfaces--
      throw err
    }
    return
  }
  if (opcode === XdgWmBaseRequest.Pong) {
    conn.receivePong(wmBase, asUint(args[0]))
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown xdg_wm_base#${opcode}`)
}

function handleXdgPositioner(
  conn: WaylandConnection,
  obj: ProtocolObject<XdgPositionerState>,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  const pos = obj.data
  if (opcode === XdgPositionerRequest.Destroy) {
    conn.destroyClientObject(obj.id)
    return
  }
  if (opcode === XdgPositionerRequest.SetSize) {
    setPositionerSize(pos, asInt(args[0]), asInt(args[1]))
    return
  }
  if (opcode === XdgPositionerRequest.SetAnchorRect) {
    const [x, y, width, height] = args.map(asInt)
    setPositionerAnchorRect(pos, { x: x!, y: y!, width: width!, height: height! })
    return
  }
  if (opcode === XdgPositionerRequest.SetAnchor) {
    pos.rules = { ...pos.rules, anchor: asUint(args[0]) }
    return
  }
  if (opcode === XdgPositionerRequest.SetGravity) {
    pos.rules = { ...pos.rules, gravity: asUint(args[0]) }
    return
  }
  if (opcode === XdgPositionerRequest.SetConstraintAdjustment) {
    pos.rules = { ...pos.rules, constraintAdjustment: asUint(args[0]) }
    return
  }
  if (opcode === XdgPositionerRequest.SetOffset) {
    pos.rules = { ...pos.rules, offsetX: asInt(args[0]), offsetY: asInt(args[1]) }
    return
  }
  if (opcode === XdgPositionerRequest.SetReactive) {
    pos.rules = { ...pos.rules, isReactive: true }
    return
  }
  // Both say what the parent is about to be, which the compositor may use. The page places popups
  // by where the parent is, and places a reactive one again once that has moved.
  if (
    opcode === XdgPositionerRequest.SetParentSize ||
    opcode === XdgPositionerRequest.SetParentConfigure
  ) {
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown xdg_positioner#${opcode}`)
}

function handleXdgSurface(
  conn: WaylandConnection,
  obj: ProtocolObject<XdgSurfaceState>,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  const xdgSurface = obj.data
  if (opcode === XdgSurfaceRequest.Destroy) {
    destroyXdgSurface(xdgSurface)
    const { surface } = xdgSurface
    if (!surface.destroyed) conn.xdgSurfacesBySurface.delete(surface.id)
    conn.destroyClientObject(obj.id)
    return
  }
  if (opcode === XdgSurfaceRequest.GetToplevel) {
    const id = asUint(args[0])
    const toplevel = createXdgToplevel(id, xdgSurface, conn.nextIncarnation())
    conn.objects.registerClient(id, InterfaceName.XdgToplevel, obj.version, toplevel, obj.id)
    return
  }
  if (opcode === XdgSurfaceRequest.GetPopup) {
    const id = asUint(args[0])
    const parentId = asUint(args[1])
    const parent =
      parentId === 0
        ? null
        : conn.objects.require<XdgSurfaceState>(parentId, InterfaceName.XdgSurface, obj.id).data
    const positioner = conn.objects.require<XdgPositionerState>(
      asUint(args[2]),
      InterfaceName.XdgPositioner,
      obj.id,
    ).data
    const rules = requireCompleteRules(positioner, xdgSurface.wmBase.id)
    const popup = createXdgPopup(id, xdgSurface, parent, rules, conn.nextIncarnation())
    conn.objects.registerClient(id, InterfaceName.XdgPopup, obj.version, popup, obj.id)
    conn.popupStack.push(popup)
    return
  }
  if (opcode === XdgSurfaceRequest.SetWindowGeometry) {
    setXdgWindowGeometry(xdgSurface, asInt(args[0]), asInt(args[1]), asInt(args[2]), asInt(args[3]))
    return
  }
  if (opcode === XdgSurfaceRequest.AckConfigure) {
    const accepted = ackXdgConfigure(xdgSurface, asUint(args[0]))
    conn.webGpu.resize(xdgSurface.surface, accepted, windowGeometry(xdgSurface))
    if (xdgSurface.pendingConfigures.length === 0 && xdgSurface.toplevel) {
      conn.flushCoalescedToplevelConfigure(xdgSurface.toplevel)
    }
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown xdg_surface#${opcode}`)
}

function handleXdgToplevel(
  conn: WaylandConnection,
  obj: ProtocolObject<XdgToplevelState>,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  const toplevel = obj.data
  if (opcode === XdgToplevelRequest.Destroy) {
    const { surface, initialConfigureSent } = toplevel.xdgSurface
    conn.dismissPopupsOn(toplevel.xdgSurface)
    destroyXdgToplevel(toplevel)
    conn.destroyClientObject(obj.id)
    if (!initialConfigureSent) return
    conn.toplevelUnmapped(toplevel)
    conn.retireSurface(surface)
    return
  }
  if (opcode === XdgToplevelRequest.SetParent) {
    const parentId = asUint(args[0])
    const parent =
      parentId === 0
        ? null
        : conn.objects.require<XdgToplevelState>(parentId, InterfaceName.XdgToplevel, obj.id).data
    setToplevelParent(toplevel, parent)
    conn.sink.onToplevelUpdated?.(snapshotToplevel(conn.connectionGen, toplevel))
    return
  }
  if (opcode === XdgToplevelRequest.SetTitle) {
    toplevel.title = asString(args[0])
    conn.sink.onToplevelUpdated?.(snapshotToplevel(conn.connectionGen, toplevel))
    return
  }
  if (opcode === XdgToplevelRequest.SetAppId) {
    toplevel.appId = asString(args[0])
    conn.sink.onToplevelUpdated?.(snapshotToplevel(conn.connectionGen, toplevel))
    return
  }
  if (opcode === XdgToplevelRequest.Move) {
    conn.objects.require(asUint(args[0]), InterfaceName.WlSeat, obj.id)
    const serial = asUint(args[1])
    if (hasValidInputSerial(conn.focus, serial)) {
      conn.sink.onToplevelMoveRequested?.(conn.connectionGen, toplevel.id, serial)
    }
    return
  }
  if (opcode === XdgToplevelRequest.Resize) {
    conn.objects.require(asUint(args[0]), InterfaceName.WlSeat, obj.id)
    const serial = asUint(args[1])
    const edges = asUint(args[2])
    if (hasValidInputSerial(conn.focus, serial)) {
      conn.sink.onToplevelResizeRequested?.(conn.connectionGen, toplevel.id, serial, edges)
    }
    return
  }
  if (opcode === XdgToplevelRequest.SetMaxSize) {
    const maxWidth = Math.max(0, asInt(args[0]))
    const maxHeight = Math.max(0, asInt(args[1]))
    toplevel.requestedLimits = { ...toplevel.requestedLimits, maxWidth, maxHeight }
    return
  }
  if (opcode === XdgToplevelRequest.SetMinSize) {
    const minWidth = Math.max(0, asInt(args[0]))
    const minHeight = Math.max(0, asInt(args[1]))
    toplevel.requestedLimits = { ...toplevel.requestedLimits, minWidth, minHeight }
    return
  }
  const stateRequest = TOPLEVEL_STATE_REQUESTS.get(opcode)
  if (stateRequest) {
    const [state, value] = stateRequest
    if (holdToplevelStateRequest(toplevel, state, value)) return
    conn.sink.onToplevelStateRequested?.(conn.connectionGen, toplevel.id, state, value)
    return
  }
  if (opcode === XdgToplevelRequest.ShowWindowMenu) {
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown xdg_toplevel#${opcode}`)
}

function handleXdgPopup(
  conn: WaylandConnection,
  obj: ProtocolObject<XdgPopupState>,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  const popup = obj.data
  if (opcode === XdgPopupRequest.Destroy) {
    const top = conn.popupStack[conn.popupStack.length - 1]
    if (top && top !== popup && conn.popupStack.includes(popup)) {
      throw new ProtocolError(
        popup.xdgSurface.wmBase.id,
        XdgWmBaseError.NotTheTopmostPopup,
        `xdg_popup ${popup.id} destroyed before topmost popup ${top.id}`,
      )
    }
    const idx = conn.popupStack.indexOf(popup)
    if (idx >= 0) conn.popupStack.splice(idx, 1)
    // After a dismissal the client may still have made popups from this one.
    conn.dismissPopupsOn(popup.xdgSurface)
    if (!popup.dismissed) conn.popupClosed(popup)
    destroyXdgPopup(popup)
    conn.destroyClientObject(obj.id)
    return
  }
  if (opcode === XdgPopupRequest.Grab) {
    conn.objects.require(asUint(args[0]), InterfaceName.WlSeat, obj.id)
    const serial = asUint(args[1])
    if (popup.dismissed) return
    if (!hasValidInputSerial(conn.focus, serial)) {
      conn.dismissPopup(popup)
      return
    }
    popup.grabbed = true
    conn.pointerConstraints.popupGrabbed()
    if (popup.xdgSurface.initialConfigureSent) {
      conn.sink.onPopupRegistered?.(snapshotPopup(conn.connectionGen, popup))
    }
    return
  }
  if (opcode === XdgPopupRequest.Reposition) {
    const positioner = conn.objects.require<XdgPositionerState>(
      asUint(args[0]),
      InterfaceName.XdgPositioner,
      obj.id,
    ).data
    popup.rules = requireCompleteRules(positioner, popup.xdgSurface.wmBase.id)
    popup.repositionToken = asUint(args[1])
    // A popup that is yet to open hears of it in its first configure.
    if (popup.xdgSurface.initialConfigureSent) conn.requestPopupPlacement(popup)
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown xdg_popup#${opcode}`)
}

function handleOutput(
  conn: WaylandConnection,
  obj: ProtocolObject<BoundOutput>,
  opcode: number,
): void {
  if (opcode === WlOutputRequest.Release) {
    conn.outputs.delete(obj.id)
    conn.destroyClientObject(obj.id)
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown wl_output#${opcode}`)
}

function handleSeat(
  conn: WaylandConnection,
  obj: ProtocolObject<BoundSeat>,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  const seat = obj.data
  if (opcode === WlSeatRequest.Release) {
    conn.seats.delete(seat.id)
    conn.destroyClientObject(seat.id)
    return
  }
  if (opcode === WlSeatRequest.GetPointer) {
    const id = asUint(args[0])
    conn.objects.registerClient(id, InterfaceName.WlPointer, obj.version, seat, obj.id)
    seat.pointers.add(id)
    conn.sendPointerInit(id)
    return
  }
  if (opcode === WlSeatRequest.GetKeyboard) {
    const id = asUint(args[0])
    conn.objects.registerClient(id, InterfaceName.WlKeyboard, obj.version, seat, obj.id)
    seat.keyboards.add(id)
    conn.sendKeyboardInit(id, obj.version)
    return
  }
  if (opcode === WlSeatRequest.GetTouch) {
    const id = asUint(args[0])
    conn.objects.registerClient(id, InterfaceName.WlTouch, obj.version, seat, obj.id)
    seat.touches.add(id)
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown wl_seat#${opcode}`)
}

function handlePointer(
  conn: WaylandConnection,
  obj: ProtocolObject<BoundSeat>,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  if (opcode === WlPointerRequest.Release) {
    obj.data.pointers.delete(obj.id)
    conn.destroyClientObject(obj.id)
    return
  }
  if (opcode === WlPointerRequest.SetCursor) {
    const serial = asUint(args[0])
    if (conn.focus.pointerEnterSerial !== serial) return
    const surfaceId = asUint(args[1])
    const hotspotX = asInt(args[2])
    const hotspotY = asInt(args[3])
    if (surfaceId === 0) {
      conn.sink.onCursorUpdated?.({
        connectionGen: conn.connectionGen,
        serial,
        surfaceId: null,
        surfaceIncarnation: null,
        hotspotX,
        hotspotY,
      })
      return
    }
    const surface = conn.objects.require<SurfaceState>(
      surfaceId,
      InterfaceName.WlSurface,
      obj.id,
    ).data
    conn.requireNoXdgSurface(surface, obj.id, WlPointerError.Role)
    assignSurfaceRole(surface, SurfaceRole.Cursor, obj.id, obj.id, WlPointerError.Role)
    conn.sink.onCursorUpdated?.({
      connectionGen: conn.connectionGen,
      serial,
      surfaceId: surface.id,
      surfaceIncarnation: surface.incarnation,
      hotspotX,
      hotspotY,
    })
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown wl_pointer#${opcode}`)
}

function handleKeyboard(
  conn: WaylandConnection,
  obj: ProtocolObject<BoundSeat>,
  opcode: number,
): void {
  if (opcode === WlKeyboardRequest.Release) {
    obj.data.keyboards.delete(obj.id)
    conn.destroyClientObject(obj.id)
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown wl_keyboard#${opcode}`)
}

function handleTouch(
  conn: WaylandConnection,
  obj: ProtocolObject<BoundSeat>,
  opcode: number,
): void {
  if (opcode === WlTouchRequest.Release) {
    obj.data.touches.delete(obj.id)
    conn.destroyClientObject(obj.id)
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown wl_touch#${opcode}`)
}

function handleDataDeviceManager(
  conn: WaylandConnection,
  obj: ProtocolObject,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  if (opcode === WlDataDeviceManagerRequest.CreateDataSource) {
    const id = asUint(args[0])
    const source: DataSourceState = {
      id,
      version: obj.version,
      destroyed: false,
      mimeTypes: [],
      dndActions: 0,
      actionsSet: false,
    }
    conn.objects.registerClient(id, InterfaceName.WlDataSource, obj.version, source, obj.id)
    return
  }
  if (opcode === WlDataDeviceManagerRequest.GetDataDevice) {
    const id = asUint(args[0])
    const seatId = asUint(args[1])
    conn.objects.require<BoundSeat>(seatId, InterfaceName.WlSeat, obj.id)
    const device: DataDeviceState = {
      id,
      version: obj.version,
      seatId,
      destroyed: false,
      activeSelectionOfferId: null,
    }
    conn.objects.registerClient(id, InterfaceName.WlDataDevice, obj.version, device, obj.id)
    conn.dataDevices.set(id, device)
    return
  }
  throw new ProtocolError(
    obj.id,
    WlDisplayError.InvalidMethod,
    `unknown wl_data_device_manager#${opcode}`,
  )
}

function handleDataSource(
  conn: WaylandConnection,
  obj: ProtocolObject<DataSourceState>,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  const source = obj.data
  if (opcode === WlDataSourceRequest.Destroy) {
    source.destroyed = true
    if (conn.activeSelectionSource === source) {
      conn.setActiveSelectionSource(null)
      conn.sink.onSelectionChanged?.({
        connectionGen: conn.connectionGen,
        sourceId: null,
        mimeTypes: [],
      })
    }
    conn.destroyClientObject(obj.id)
    return
  }
  if (opcode === WlDataSourceRequest.Offer) {
    source.mimeTypes.push(asString(args[0]))
    return
  }
  if (opcode === WlDataSourceRequest.SetActions) {
    setDataSourceActions(source, asUint(args[0]))
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown wl_data_source#${opcode}`)
}

function handleDataOffer(
  conn: WaylandConnection,
  obj: ProtocolObject<DataOfferState>,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  const offer = obj.data
  if (opcode === WlDataOfferRequest.Destroy) {
    offer.destroyed = true
    conn.destroyClientObject(obj.id)
    return
  }
  if (opcode === WlDataOfferRequest.Accept) {
    offer.acceptedMime = asNullableString(args[1])
    return
  }
  if (opcode === WlDataOfferRequest.Receive) {
    const mimeType = asString(args[0])
    const fdHandle = asUint(args[1])
    conn.handleDataOfferReceive(offer, mimeType, fdHandle)
    return
  }
  if (opcode === WlDataOfferRequest.Finish) {
    offer.finished = true
    return
  }
  if (opcode === WlDataOfferRequest.SetActions) {
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown wl_data_offer#${opcode}`)
}

function handleDataDevice(
  conn: WaylandConnection,
  obj: ProtocolObject<DataDeviceState>,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  if (opcode === WlDataDeviceRequest.Release) {
    obj.data.destroyed = true
    conn.dataDevices.delete(obj.id)
    conn.destroyClientObject(obj.id)
    return
  }
  if (opcode === WlDataDeviceRequest.SetSelection) {
    const sourceId = asUint(args[0])
    const serial = asUint(args[1])
    if (!hasValidInputSerial(conn.focus, serial)) return
    const source =
      sourceId === 0
        ? null
        : conn.objects.require<DataSourceState>(sourceId, InterfaceName.WlDataSource, obj.id).data
    conn.setActiveSelectionSource(source)
    conn.sink.onSelectionChanged?.({
      connectionGen: conn.connectionGen,
      sourceId: source ? source.id : null,
      mimeTypes: source ? source.mimeTypes.slice() : [],
    })
    return
  }
  if (opcode === WlDataDeviceRequest.StartDrag) {
    return
  }
  throw new ProtocolError(obj.id, WlDisplayError.InvalidMethod, `unknown wl_data_device#${opcode}`)
}

function handleDecorationManager(
  conn: WaylandConnection,
  obj: ProtocolObject,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  if (opcode === ZxdgDecorationManagerV1Request.Destroy) {
    conn.destroyClientObject(obj.id)
    return
  }
  if (opcode === ZxdgDecorationManagerV1Request.GetToplevelDecoration) {
    const id = asUint(args[0])
    conn.objects.require<XdgToplevelState>(asUint(args[1]), InterfaceName.XdgToplevel, obj.id)
    const state = { mode: ZxdgToplevelDecorationV1Mode.ServerSide as number }
    conn.objects.registerClient(
      id,
      InterfaceName.ZxdgToplevelDecorationV1,
      obj.version,
      state,
      obj.id,
    )
    conn.sendDecorationConfigure(id, state.mode)
    return
  }
  throw new ProtocolError(
    obj.id,
    WlDisplayError.InvalidMethod,
    `unknown zxdg_decoration_manager_v1#${opcode}`,
  )
}

function handleToplevelDecoration(
  conn: WaylandConnection,
  obj: ProtocolObject<{ mode: number }>,
  opcode: number,
  args: readonly DecodedArg[],
): void {
  if (opcode === ZxdgToplevelDecorationV1Request.Destroy) {
    conn.destroyClientObject(obj.id)
    return
  }
  if (opcode === ZxdgToplevelDecorationV1Request.SetMode) {
    obj.data.mode = asUint(args[0])
    conn.sendDecorationConfigure(obj.id, obj.data.mode)
    return
  }
  if (opcode === ZxdgToplevelDecorationV1Request.UnsetMode) {
    obj.data.mode = ZxdgToplevelDecorationV1Mode.ServerSide
    conn.sendDecorationConfigure(obj.id, obj.data.mode)
    return
  }
  throw new ProtocolError(
    obj.id,
    WlDisplayError.InvalidMethod,
    `unknown zxdg_toplevel_decoration_v1#${opcode}`,
  )
}
