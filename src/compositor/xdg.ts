import {
  DEFAULT_WINDOW_STATE,
  NO_CONFIGURE,
  WindowStateKey,
  type ConfigureSerial,
  type WindowStateKeyValue,
  type WindowStateSet,
} from '../wm/contract'
import type { PopupStateSnapshot, Rect, ToplevelRegistration, ToplevelStateSnapshot } from './ports'
import type { PopupRules } from './popup-placement'
import {
  XdgPositionerError,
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
  rules: PopupRules
}

/** What a popup takes from its positioner. The client may go on to change or destroy that one. */
export function requireCompleteRules({ rules }: XdgPositionerState, callerId: number): PopupRules {
  if (rules.width > 0 && rules.height > 0) return rules
  throw new ProtocolError(
    callerId,
    XdgWmBaseError.InvalidPositioner,
    'xdg_positioner missing valid size',
  )
}

export function setPositionerSize(pos: XdgPositionerState, width: number, height: number): void {
  if (width <= 0 || height <= 0) {
    throw new ProtocolError(pos.id, XdgPositionerError.InvalidInput, 'positioner size must be > 0')
  }
  pos.rules = { ...pos.rules, width, height }
}

export function setPositionerAnchorRect(pos: XdgPositionerState, anchorRect: Rect): void {
  if (anchorRect.width < 0 || anchorRect.height < 0) {
    throw new ProtocolError(
      pos.id,
      XdgPositionerError.InvalidInput,
      'positioner anchor rect dimensions must be >= 0',
    )
  }
  pos.rules = { ...pos.rules, anchorRect }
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
  /** The window manager's serial of the last configure that the client has agreed to. */
  accepted: ConfigureSerial
  /** The same for the last one that a commit has answered. */
  answered: ConfigureSerial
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
  /**
   * Tells the window from a later one with the same id. A client may also unmap its window and open
   * the next one on the same object.
   */
  incarnation: number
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
  /** Tells the popup from a later one with the same id, or on the same object. */
  incarnation: number
  readonly xdgSurface: XdgSurfaceState
  readonly parent: XdgSurfaceState
  destroyed: boolean
  /** The client was told to destroy it. Until then it shows nothing, whatever the client draws. */
  dismissed: boolean
  /** Where the client last asked it to be. */
  rules: PopupRules
  /** Names the `reposition` that asked for that, until the page has been asked for the place. */
  repositionToken: number | null
  /** Where the configure puts it that this popup's next commit answers. */
  accepted: Rect | null
  grabbed: boolean
}

/** The window that the popup opened from, or the popup which opened from it. */
export function windowOf({ parent }: XdgPopupState): XdgSurfaceState {
  return parent.popup ? windowOf(parent.popup) : parent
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
    accepted: NO_CONFIGURE,
    answered: NO_CONFIGURE,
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
  const parent = wanted?.xdgSurface.surface.drawnSize ? wanted : null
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

/**
 * `parent` is `null` if another protocol is to name it, and there is none that does. One that has
 * a role object comes before the popup, so no popup opens from itself, however far down.
 */
export function createXdgPopup(
  id: number,
  xdgSurface: XdgSurfaceState,
  parent: XdgSurfaceState | null,
  rules: PopupRules,
  incarnation: number,
): XdgPopupState {
  if (xdgSurface.toplevel || xdgSurface.popup) {
    throw new ProtocolError(
      xdgSurface.id,
      XdgSurfaceError.AlreadyConstructed,
      `xdg_surface ${xdgSurface.id} already has a role object`,
    )
  }
  if (!parent?.toplevel && !parent?.popup) {
    throw new ProtocolError(
      xdgSurface.wmBase.id,
      XdgWmBaseError.InvalidPopupParent,
      `the parent of xdg_popup ${id} is no window or popup`,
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
    incarnation,
    xdgSurface,
    parent,
    destroyed: false,
    dismissed: false,
    rules,
    repositionToken: null,
    accepted: null,
    grabbed: false,
  }
  xdgSurface.popup = popup
  return popup
}

/** Whether the page has this window or popup, so that popups can open from it. */
export function canHavePopups({ surface, initialConfigureSent, popup }: XdgSurfaceState): boolean {
  return initialConfigureSent && !surface.destroyed && !popup?.dismissed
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
  xdgSurface.accepted = accepted.wmSerial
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
  const { toplevel, popup } = xdgSurface
  const canOpen = toplevel !== null || (popup !== null && !popup.dismissed)
  if (!xdgSurface.initialConfigureSent && canOpen) {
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
    popupIncarnation: popup.incarnation,
    parentSurfaceId: popup.parent.surface.id,
    parentSurfaceIncarnation: popup.parent.surface.incarnation,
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
