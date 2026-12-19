import {
  DEFAULT_WINDOW_STATE,
  NO_CONFIGURE,
  WindowStateKey,
  type ConfigureSerial,
  type WindowStateKeyValue,
  type WindowStateSet,
} from '../wm/contract'
import type { PopupStateSnapshot, Rect, ToplevelRegistration, ToplevelStateSnapshot } from './ports'
import {
  XdgPositionerAnchor,
  XdgPositionerConstraintAdjustment,
  XdgPositionerError,
  XdgPositionerGravity,
  XdgSurfaceError,
  XdgToplevelError,
  XdgWmBaseError,
} from './protocol/enums'
import {
  assignSurfaceRole,
  clearSurfaceRoleObject,
  SurfaceRole,
  type SurfaceState,
} from './surface'
import { ProtocolError } from './wire'

export interface XdgPositionerState {
  readonly id: number
  width: number
  height: number
  anchorX: number
  anchorY: number
  anchorWidth: number
  anchorHeight: number
  anchor: number
  gravity: number
  constraintAdjustment: number
  offsetX: number
  offsetY: number
  reactive: boolean
}

export function createPositionerState(id: number): XdgPositionerState {
  return {
    id,
    width: 0,
    height: 0,
    anchorX: 0,
    anchorY: 0,
    anchorWidth: 0,
    anchorHeight: 0,
    anchor: XdgPositionerAnchor.None,
    gravity: XdgPositionerGravity.None,
    constraintAdjustment: XdgPositionerConstraintAdjustment.None,
    offsetX: 0,
    offsetY: 0,
    reactive: false,
  }
}

export function validatePositionerComplete(pos: XdgPositionerState, callerId: number): void {
  if (pos.width <= 0 || pos.height <= 0) {
    throw new ProtocolError(
      callerId,
      XdgWmBaseError.InvalidPositioner,
      'xdg_positioner missing valid size',
    )
  }
  if (pos.anchorWidth < 0 || pos.anchorHeight < 0) {
    throw new ProtocolError(
      callerId,
      XdgWmBaseError.InvalidPositioner,
      'xdg_positioner has negative anchor rect dimensions',
    )
  }
}

export function setPositionerSize(pos: XdgPositionerState, width: number, height: number): void {
  if (width <= 0 || height <= 0) {
    throw new ProtocolError(pos.id, XdgPositionerError.InvalidInput, 'positioner size must be > 0')
  }
  pos.width = width
  pos.height = height
}

export function setPositionerAnchorRect(
  pos: XdgPositionerState,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  if (width < 0 || height < 0) {
    throw new ProtocolError(
      pos.id,
      XdgPositionerError.InvalidInput,
      'positioner anchor rect dimensions must be >= 0',
    )
  }
  pos.anchorX = x
  pos.anchorY = y
  pos.anchorWidth = width
  pos.anchorHeight = height
}

function anchorPointX(pos: XdgPositionerState): number {
  const a = pos.anchor
  if (
    a === XdgPositionerAnchor.Left ||
    a === XdgPositionerAnchor.TopLeft ||
    a === XdgPositionerAnchor.BottomLeft
  ) {
    return pos.anchorX
  }
  if (
    a === XdgPositionerAnchor.Right ||
    a === XdgPositionerAnchor.TopRight ||
    a === XdgPositionerAnchor.BottomRight
  ) {
    return pos.anchorX + pos.anchorWidth
  }
  return pos.anchorX + Math.trunc(pos.anchorWidth / 2)
}

function anchorPointY(pos: XdgPositionerState): number {
  const a = pos.anchor
  if (
    a === XdgPositionerAnchor.Top ||
    a === XdgPositionerAnchor.TopLeft ||
    a === XdgPositionerAnchor.TopRight
  ) {
    return pos.anchorY
  }
  if (
    a === XdgPositionerAnchor.Bottom ||
    a === XdgPositionerAnchor.BottomLeft ||
    a === XdgPositionerAnchor.BottomRight
  ) {
    return pos.anchorY + pos.anchorHeight
  }
  return pos.anchorY + Math.trunc(pos.anchorHeight / 2)
}

function applyGravityX(x: number, width: number, gravity: number): number {
  if (
    gravity === XdgPositionerGravity.Left ||
    gravity === XdgPositionerGravity.TopLeft ||
    gravity === XdgPositionerGravity.BottomLeft
  ) {
    return x - width
  }
  if (
    gravity === XdgPositionerGravity.Right ||
    gravity === XdgPositionerGravity.TopRight ||
    gravity === XdgPositionerGravity.BottomRight
  ) {
    return x
  }
  return x - Math.trunc(width / 2)
}

function applyGravityY(y: number, height: number, gravity: number): number {
  if (
    gravity === XdgPositionerGravity.Top ||
    gravity === XdgPositionerGravity.TopLeft ||
    gravity === XdgPositionerGravity.TopRight
  ) {
    return y - height
  }
  if (
    gravity === XdgPositionerGravity.Bottom ||
    gravity === XdgPositionerGravity.BottomLeft ||
    gravity === XdgPositionerGravity.BottomRight
  ) {
    return y
  }
  return y - Math.trunc(height / 2)
}

function clampAxis(
  pos: number,
  size: number,
  minBound: number,
  maxBound: number,
  allowSlide: boolean,
  allowResize: boolean,
): { pos: number; size: number } {
  let nextPos = pos
  let nextSize = size
  if (allowSlide) {
    if (nextPos + nextSize > maxBound) nextPos = maxBound - nextSize
    if (nextPos < minBound) nextPos = minBound
  }
  if (allowResize) {
    if (nextPos < minBound) {
      nextSize -= minBound - nextPos
      nextPos = minBound
    }
    if (nextPos + nextSize > maxBound) {
      nextSize = maxBound - nextPos
    }
    if (nextSize < 1) nextSize = 1
  }
  return { pos: nextPos, size: nextSize }
}

export function computePopupGeometry(
  pos: XdgPositionerState,
  parentOriginX: number,
  parentOriginY: number,
  workArea: Rect,
): Rect {
  const rawX = applyGravityX(anchorPointX(pos), pos.width, pos.gravity) + pos.offsetX
  const rawY = applyGravityY(anchorPointY(pos), pos.height, pos.gravity) + pos.offsetY
  const adj = pos.constraintAdjustment
  const minRelX = workArea.x - parentOriginX
  const maxRelX = workArea.x + workArea.width - parentOriginX
  const minRelY = workArea.y - parentOriginY
  const maxRelY = workArea.y + workArea.height - parentOriginY

  const horiz = clampAxis(
    rawX,
    pos.width,
    minRelX,
    maxRelX,
    (adj & XdgPositionerConstraintAdjustment.SlideX) !== 0,
    (adj & XdgPositionerConstraintAdjustment.ResizeX) !== 0,
  )
  const vert = clampAxis(
    rawY,
    pos.height,
    minRelY,
    maxRelY,
    (adj & XdgPositionerConstraintAdjustment.SlideY) !== 0,
    (adj & XdgPositionerConstraintAdjustment.ResizeY) !== 0,
  )
  return { x: horiz.pos, y: vert.pos, width: horiz.size, height: vert.size }
}

export interface XdgWmBaseState {
  readonly id: number
  readonly version: number
  destroyed: boolean
  liveSurfaces: number
  pendingPings: Set<number>
}

export interface PendingConfigure {
  readonly serial: number
  readonly width: number
  readonly height: number
  readonly wmSerial: ConfigureSerial
  /** Where this puts a popup, or `null` for a window. */
  readonly popupGeometry: Rect | null
}

export interface XdgSurfaceState {
  readonly id: number
  readonly wmBase: XdgWmBaseState
  readonly surface: SurfaceState
  destroyed: boolean
  toplevel: XdgToplevelState | null
  popup: XdgPopupState | null
  pendingConfigures: PendingConfigure[]
  initialConfigureSent: boolean
  initialAcked: boolean
  /** The window manager's serial of the configure this surface's next commit answers. */
  answers: ConfigureSerial
  /** What the client asked for with `set_window_geometry`, until a commit takes it. */
  pendingGeometry: Rect | null
  /** What the client set as its window, or `null` while that is all its surfaces cover. */
  setGeometry: Rect | null
}

export interface ToplevelConfigureSpec {
  readonly width: number
  readonly height: number
  readonly states: readonly number[]
  /** A reply to a client state request: sent even when it repeats the last configure. */
  readonly force: boolean
  /**
   * The window manager's own serial, which comes back as `answers` on the commits that answer this
   * configure. Protocol serials are the client's.
   */
  readonly wmSerial: ConfigureSerial
}

/** How small and how large the client lets its window get. `0` stands for no limit. */
export interface SizeLimits {
  readonly minWidth: number
  readonly minHeight: number
  readonly maxWidth: number
  readonly maxHeight: number
}

const NO_LIMITS: SizeLimits = { minWidth: 0, minHeight: 0, maxWidth: 0, maxHeight: 0 }

export interface XdgToplevelState {
  readonly id: number
  /** Tells it from a later one that the client gives the same id. */
  readonly incarnation: number
  readonly xdgSurface: XdgSurfaceState
  destroyed: boolean
  title: string
  appId: string
  /** A window that is on the page. Once that closes, its own parent takes its place for good. */
  parent: XdgToplevelState | null
  limits: SizeLimits
  /** What the next commit takes as `limits`: the same object, unless the client set new ones. */
  requestedLimits: SizeLimits
  /** State requested before registration, reported with it and then cleared. */
  requestedBeforeRegistration: WindowStateSet
  stateReplyBeforeRegistration: boolean
  lastSentConfigure: ToplevelConfigureSpec | null
  coalescedConfigure: ToplevelConfigureSpec | null
}

export function sameToplevelConfigure(
  left: ToplevelConfigureSpec | null,
  right: ToplevelConfigureSpec,
): boolean {
  if (!left) return false
  if (left.width !== right.width || left.height !== right.height) return false
  if (left.states.length !== right.states.length) return false
  for (let i = 0; i < left.states.length; i++) {
    if (left.states[i] !== right.states[i]) return false
  }
  return true
}

export interface XdgPopupState {
  readonly id: number
  readonly xdgSurface: XdgSurfaceState
  readonly parent: XdgSurfaceState | null
  destroyed: boolean
  /** Where the client last asked it to be, which the next configure says. */
  geometry: Rect
  /** Names the `reposition` that asked for that, until a configure has told the client. */
  repositionToken: number | null
  /** Where the configure puts it that this popup's next commit answers. */
  accepted: Rect | null
  grabbed: boolean
}

/**
 * A surface keeps its role for life, but a client may give it new role objects: GTK destroys them
 * to hide a window and makes new ones to show it again.
 */
function canBecomeXdgSurface({ role, roleObjectId }: SurfaceState): boolean {
  if (role === null) return true
  const isWindowRole = role === SurfaceRole.Toplevel || role === SurfaceRole.Popup
  return isWindowRole && roleObjectId === null
}

export function createXdgSurface(
  id: number,
  wmBase: XdgWmBaseState,
  surface: SurfaceState,
  hasXdgSurface: boolean,
): XdgSurfaceState {
  if (hasXdgSurface || !canBecomeXdgSurface(surface)) {
    throw new ProtocolError(
      wmBase.id,
      XdgWmBaseError.Role,
      `surface ${surface.id} already has ${surface.role ?? 'an xdg_surface'}`,
    )
  }
  const { drawnSize, committedBuffer, pending } = surface
  if (drawnSize !== null || committedBuffer !== null || pending.pendingBuffer !== null) {
    throw new ProtocolError(
      id,
      XdgSurfaceError.UnconfiguredBuffer,
      `surface ${surface.id} already has a buffer attached before xdg_surface creation`,
    )
  }
  wmBase.liveSurfaces++
  return {
    id,
    wmBase,
    surface,
    destroyed: false,
    toplevel: null,
    popup: null,
    pendingConfigures: [],
    initialConfigureSent: false,
    initialAcked: false,
    answers: NO_CONFIGURE,
    pendingGeometry: null,
    setGeometry: null,
  }
}

export function createXdgToplevel(
  id: number,
  xdgSurface: XdgSurfaceState,
  incarnation: number,
): XdgToplevelState {
  if (xdgSurface.toplevel || xdgSurface.popup) {
    throw new ProtocolError(
      xdgSurface.id,
      XdgSurfaceError.AlreadyConstructed,
      `xdg_surface ${xdgSurface.id} already has a role object`,
    )
  }
  assignSurfaceRole(
    xdgSurface.surface,
    SurfaceRole.Toplevel,
    id,
    xdgSurface.wmBase.id,
    XdgWmBaseError.Role,
  )
  const toplevel: XdgToplevelState = {
    id,
    incarnation,
    xdgSurface,
    destroyed: false,
    title: '',
    appId: '',
    parent: null,
    limits: NO_LIMITS,
    requestedLimits: NO_LIMITS,
    requestedBeforeRegistration: DEFAULT_WINDOW_STATE,
    stateReplyBeforeRegistration: false,
    lastSentConfigure: null,
    coalescedConfigure: null,
  }
  xdgSurface.toplevel = toplevel
  return toplevel
}

/** A parent without a window on the page counts as none. */
export function setToplevelParent(
  toplevel: XdgToplevelState,
  wanted: XdgToplevelState | null,
): void {
  const parent = wanted?.xdgSurface.initialConfigureSent ? wanted : null
  let ancestor = parent
  while (ancestor && ancestor !== toplevel) ancestor = ancestor.parent
  if (ancestor) {
    throw new ProtocolError(
      toplevel.id,
      XdgToplevelError.InvalidParent,
      `xdg_toplevel ${toplevel.id} cannot be its own ancestor`,
    )
  }
  toplevel.parent = parent
}

export function createXdgPopup(
  id: number,
  xdgSurface: XdgSurfaceState,
  parent: XdgSurfaceState | null,
  geometry: Rect,
): XdgPopupState {
  if (xdgSurface.toplevel || xdgSurface.popup) {
    throw new ProtocolError(
      xdgSurface.id,
      XdgSurfaceError.AlreadyConstructed,
      `xdg_surface ${xdgSurface.id} already has a role object`,
    )
  }
  assignSurfaceRole(
    xdgSurface.surface,
    SurfaceRole.Popup,
    id,
    xdgSurface.wmBase.id,
    XdgWmBaseError.Role,
  )
  const popup: XdgPopupState = {
    id,
    xdgSurface,
    parent,
    destroyed: false,
    geometry,
    repositionToken: null,
    accepted: null,
    grabbed: false,
  }
  xdgSurface.popup = popup
  return popup
}

export function setXdgWindowGeometry(
  xdgSurface: XdgSurfaceState,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  if (width <= 0 || height <= 0) {
    throw new ProtocolError(
      xdgSurface.id,
      XdgSurfaceError.InvalidSize,
      `invalid xdg_surface window geometry ${width}x${height}`,
    )
  }
  xdgSurface.pendingGeometry = { x, y, width, height }
}

export function ackXdgConfigure(xdgSurface: XdgSurfaceState, serial: number) {
  const idx = xdgSurface.pendingConfigures.findIndex((configure) => configure.serial === serial)
  if (idx < 0) {
    throw new ProtocolError(
      xdgSurface.wmBase.id,
      XdgWmBaseError.InvalidSurfaceState,
      `invalid ack_configure serial ${serial} for xdg_surface ${xdgSurface.id}`,
    )
  }
  const accepted = xdgSurface.pendingConfigures[idx]!
  xdgSurface.pendingConfigures.splice(0, idx + 1)
  xdgSurface.answers = accepted.wmSerial
  if (xdgSurface.popup) xdgSurface.popup.accepted = accepted.popupGeometry
  xdgSurface.initialAcked = true
  return accepted
}

export interface XdgCommitOutcome {
  readonly needsInitialConfigure: boolean
  readonly willUnmap: boolean
}

/** To the client, a lost frame is a buffer like any other. */
export function validateXdgCommitBeforeApply(xdgSurface: XdgSurfaceState): XdgCommitOutcome {
  const { pending, drawnSize } = xdgSurface.surface
  const { attachChanged, pendingBuffer, lostFrame } = pending
  const bringsFrame = lostFrame !== null || pendingBuffer !== null
  const takesFrame = attachChanged && pendingBuffer === null

  if (!xdgSurface.initialAcked && bringsFrame) {
    throw new ProtocolError(
      xdgSurface.id,
      XdgSurfaceError.UnconfiguredBuffer,
      `buffer attached to xdg_surface ${xdgSurface.id} before initial ack_configure`,
    )
  }
  if (takesFrame && drawnSize !== null) {
    unmapXdgSurface(xdgSurface)
    return { needsInitialConfigure: false, willUnmap: true }
  }
  // A commit between two role objects opens no window, so the next one still needs its own.
  const hasRoleObject = xdgSurface.toplevel !== null || xdgSurface.popup !== null
  if (!xdgSurface.initialConfigureSent && hasRoleObject) {
    xdgSurface.initialConfigureSent = true
    return { needsInitialConfigure: true, willUnmap: false }
  }
  return { needsInitialConfigure: false, willUnmap: false }
}

/**
 * The next window or popup on this xdg_surface starts over with an initial commit. A buffer that
 * the surface still has is not part of it.
 */
function unmapXdgSurface(xdgSurface: XdgSurfaceState): void {
  xdgSurface.surface.drawnSize = null
  xdgSurface.pendingGeometry = null
  xdgSurface.setGeometry = null
  xdgSurface.initialConfigureSent = false
  xdgSurface.initialAcked = false
  xdgSurface.pendingConfigures = []
  xdgSurface.surface.configuredSize = null
  if (xdgSurface.popup) xdgSurface.popup.accepted = null
  if (!xdgSurface.toplevel) return
  xdgSurface.toplevel.coalescedConfigure = null
  xdgSurface.toplevel.lastSentConfigure = null
}

export function snapshotToplevel(
  connectionGen: number,
  toplevel: XdgToplevelState,
): ToplevelStateSnapshot {
  return {
    connectionGen,
    surfaceId: toplevel.xdgSurface.surface.id,
    surfaceIncarnation: toplevel.xdgSurface.surface.incarnation,
    toplevelId: toplevel.id,
    toplevelIncarnation: toplevel.incarnation,
    title: toplevel.title,
    appId: toplevel.appId,
    parentToplevelId: toplevel.parent?.id ?? null,
    ...toplevel.limits,
  }
}

/** Snapshots a toplevel at its initial commit and clears the state requested before it. */
export function registerToplevel(
  connectionGen: number,
  toplevel: XdgToplevelState,
): ToplevelRegistration {
  const registration: ToplevelRegistration = {
    ...snapshotToplevel(connectionGen, toplevel),
    requested: toplevel.requestedBeforeRegistration,
    stateReply: toplevel.stateReplyBeforeRegistration,
  }
  toplevel.requestedBeforeRegistration = DEFAULT_WINDOW_STATE
  toplevel.stateReplyBeforeRegistration = false
  return registration
}

/**
 * Records a state request made before the toplevel registered. Returns false once registered:
 * the caller then reports the request as an edge-triggered event instead.
 */
export function holdToplevelStateRequest(
  toplevel: XdgToplevelState,
  state: WindowStateKeyValue,
  value: boolean,
): boolean {
  if (toplevel.xdgSurface.initialConfigureSent) return false
  toplevel.requestedBeforeRegistration = {
    ...toplevel.requestedBeforeRegistration,
    [state]: value,
  }
  if (state !== WindowStateKey.Minimized) toplevel.stateReplyBeforeRegistration = true
  return true
}

export function snapshotPopup(connectionGen: number, popup: XdgPopupState): PopupStateSnapshot {
  return {
    connectionGen,
    surfaceId: popup.xdgSurface.surface.id,
    surfaceIncarnation: popup.xdgSurface.surface.incarnation,
    popupId: popup.id,
    parentSurfaceId: popup.parent ? popup.parent.surface.id : null,
    geometry: popup.geometry,
    grabbed: popup.grabbed,
  }
}

export function destroyXdgToplevel(toplevel: XdgToplevelState): void {
  if (toplevel.destroyed) return
  toplevel.destroyed = true
  unmapXdgSurface(toplevel.xdgSurface)
  toplevel.xdgSurface.toplevel = null
  clearSurfaceRoleObject(toplevel.xdgSurface.surface, toplevel.id)
}

export function destroyXdgPopup(popup: XdgPopupState): void {
  if (popup.destroyed) return
  popup.destroyed = true
  unmapXdgSurface(popup.xdgSurface)
  popup.xdgSurface.popup = null
  clearSurfaceRoleObject(popup.xdgSurface.surface, popup.id)
}

export function destroyXdgSurface(xdgSurface: XdgSurfaceState): void {
  if (xdgSurface.destroyed) return
  if (xdgSurface.toplevel && !xdgSurface.toplevel.destroyed) {
    throw new ProtocolError(
      xdgSurface.id,
      XdgSurfaceError.DefunctRoleObject,
      'xdg_surface destroyed before its xdg_toplevel',
    )
  }
  if (xdgSurface.popup && !xdgSurface.popup.destroyed) {
    throw new ProtocolError(
      xdgSurface.id,
      XdgSurfaceError.DefunctRoleObject,
      'xdg_surface destroyed before its xdg_popup',
    )
  }
  xdgSurface.destroyed = true
  if (xdgSurface.wmBase.liveSurfaces > 0) xdgSurface.wmBase.liveSurfaces--
}

export function destroyXdgWmBase(wmBase: XdgWmBaseState): void {
  if (wmBase.destroyed) return
  if (wmBase.liveSurfaces > 0) {
    throw new ProtocolError(
      wmBase.id,
      XdgWmBaseError.DefunctSurfaces,
      `xdg_wm_base ${wmBase.id} destroyed with ${wmBase.liveSurfaces} live xdg_surfaces`,
    )
  }
  wmBase.destroyed = true
}
