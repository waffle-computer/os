import {
  InterfaceName,
  XdgPopupEvent,
  XdgPopupRequest,
  XdgPositionerAnchor,
  XdgPositionerConstraintAdjustment,
  XdgPositionerGravity,
  XdgPositionerRequest,
  XdgSurfaceRequest,
  XdgWmBaseRequest,
} from '../../src/compositor/index'
import { concatWaylandBytes, encodeWaylandReq } from '../wayland-helpers'
import {
  ackConfigure,
  BIND_POINTER,
  BIND_SUBCOMPOSITOR,
  CHILD,
  CLICK,
  Colour,
  commit,
  configured,
  createBuffer,
  createSubsurface,
  createSurface,
  draw,
  GRANDCHILD,
  SEAT,
  WINDOW,
  WM_BASE,
  xdgSurfaceReq,
} from './subsurface-guests'
import { assembleShmGuest, PATCH_COMMIT, SYNC, SYNCED, type GuestStep } from './wayland-client'

interface PopupIds {
  readonly surface: number
  readonly xdg: number
  readonly role: number
  readonly buffer: number
  readonly positioner: number
}

interface Size {
  readonly width: number
  readonly height: number
}

const POPUP: PopupIds = { surface: 50, xdg: 51, role: 52, buffer: 53, positioner: 54 }
const SUBMENU: PopupIds = { surface: 60, xdg: 61, role: 62, buffer: 63, positioner: 64 }
export const POPUP_SIZE = 48
/** Further than any page is wide or high. */
const FAR_AWAY = 5000

const positionerReq = (opcode: number, args: readonly number[], id = POPUP.positioner) =>
  encodeWaylandReq(id, InterfaceName.XdgPositioner, opcode, args)
const popupReq = (opcode: number, args: readonly number[]) =>
  encodeWaylandReq(POPUP.role, InterfaceName.XdgPopup, opcode, args)

interface PopupSpec {
  readonly ids?: PopupIds
  /** The `xdg_surface` that it opens from. */
  readonly parent?: number
  readonly size?: Size
  /** What the positioner is told on top of the size. */
  readonly rules?: readonly Uint8Array[]
}

/** Creates a popup, at the top left corner of its parent by default. It opens with its next commit. */
function createPopup({
  ids: { positioner, surface, xdg, role } = POPUP,
  parent = WINDOW.xdg,
  size: { width, height } = { width: POPUP_SIZE, height: POPUP_SIZE },
  rules = [],
}: PopupSpec = {}): Uint8Array {
  const wmBaseReq = (opcode: number, args: readonly number[]) =>
    encodeWaylandReq(WM_BASE, InterfaceName.XdgWmBase, opcode, args)
  return concatWaylandBytes([
    wmBaseReq(XdgWmBaseRequest.CreatePositioner, [positioner]),
    positionerReq(XdgPositionerRequest.SetSize, [width, height], positioner),
    positionerReq(XdgPositionerRequest.SetAnchorRect, [0, 0, 1, 1], positioner),
    ...rules,
    createSurface(surface),
    wmBaseReq(XdgWmBaseRequest.GetXdgSurface, [xdg, surface]),
    xdgSurfaceReq(xdg, XdgSurfaceRequest.GetPopup, [role, parent, positioner]),
  ])
}

const openPopup = (spec: PopupSpec = {}) =>
  concatWaylandBytes([createPopup(spec), commit((spec.ids ?? POPUP).surface)])

/** Gives a popup its frame once its configure is acknowledged, along with other requests. */
const drawPopupWith = (
  { surface, xdg, buffer }: PopupIds,
  others: readonly Uint8Array[] = [],
): GuestStep => ({
  after: configured(xdg),
  acks: true,
  requests: [
    ackConfigure(xdg),
    createBuffer(buffer, POPUP_SIZE, Colour.Blue),
    draw(surface, buffer),
  ].concat(others),
})
const drawPopup = drawPopupWith(POPUP)

const { SlideX, SlideY } = XdgPositionerConstraintAdjustment
/** The compositor may move the popup to keep it on the page. */
const mayDo = (adjustment: number, id?: number) =>
  positionerReq(XdgPositionerRequest.SetConstraintAdjustment, [adjustment], id)

/**
 * Opens a menu in the same message as the first frame of its window, and a submenu in that of the
 * menu. Each goes right and down from the corner of what it opens from, as far as the page has
 * room for it.
 */
export function buildPopupsAtOnceGuestWasm(menu: Size, submenu: Size): Promise<Uint8Array> {
  const rulesFor = ({ positioner }: PopupIds) => [
    positionerReq(XdgPositionerRequest.SetAnchor, [XdgPositionerAnchor.TopLeft], positioner),
    positionerReq(XdgPositionerRequest.SetGravity, [XdgPositionerGravity.BottomRight], positioner),
    mayDo(SlideX | SlideY, positioner),
  ]
  const openMenu = openPopup({ size: menu, rules: rulesFor(POPUP) })
  const openSubmenu = openPopup({
    ids: SUBMENU,
    parent: POPUP.xdg,
    size: submenu,
    rules: rulesFor(SUBMENU),
  })
  return assembleShmGuest({
    title: 'waffle-wat-popups-at-once',
    withFirstFrame: [openMenu],
    steps: [drawPopupWith(POPUP, [openSubmenu]), drawPopupWith(SUBMENU)],
  })
}

/**
 * Opens a popup whose first commit brings a red subsurface at (8, 8), and in that a blue one
 * at (4, 4).
 */
export function buildPopupSubsurfaceGuestWasm(): Promise<Uint8Array> {
  const { surface, xdg, buffer } = POPUP
  const child = { ...CHILD, parent: surface, size: 24, colour: Colour.Red } as const
  return assembleShmGuest({
    title: 'waffle-wat-popup-tree',
    steps: [
      {
        requests: [PATCH_COMMIT, BIND_SUBCOMPOSITOR, openPopup()],
      },
      {
        after: configured(xdg),
        acks: true,
        requests: [
          ackConfigure(xdg),
          createSubsurface({ ...child, position: [8, 8] }),
          createSubsurface({ ...GRANDCHILD, parent: CHILD.surface, size: 8, position: [4, 4] }),
          commit(CHILD.surface),
          createBuffer(buffer, POPUP_SIZE, Colour.Blue),
          draw(surface, buffer),
        ],
      },
    ],
  })
}

/** A popup is centred on the corner of its window. */
export const POPUP_OPENS_AT = { x: -POPUP_SIZE / 2, y: -POPUP_SIZE / 2 } as const

/** How far a click moves the guest's popup. */
export const POPUP_MOVE = { x: 90, y: 70 } as const

/** Opens a blue popup. A click in its window moves the popup, which draws red for its new place. */
export function buildPopupMoveGuestWasm(): Promise<Uint8Array> {
  const { positioner, surface, xdg, buffer } = POPUP
  const token = 7
  const redBuffer = 55
  const small = 16
  return assembleShmGuest({
    title: 'waffle-wat-popup-move',
    steps: [
      { requests: [PATCH_COMMIT, BIND_POINTER, openPopup()] },
      {
        after: configured(xdg),
        acks: true,
        requests: [
          ackConfigure(xdg),
          createBuffer(buffer, small, Colour.Blue),
          createBuffer(redBuffer, small, Colour.Red),
          draw(surface, buffer),
        ],
      },
      {
        after: CLICK,
        requests: [
          positionerReq(XdgPositionerRequest.SetOffset, [POPUP_MOVE.x, POPUP_MOVE.y]),
          popupReq(XdgPopupRequest.Reposition, [positioner, token]),
        ],
      },
      {
        after: configured(xdg),
        acks: true,
        requests: [ackConfigure(xdg), draw(surface, redBuffer)],
      },
    ],
  })
}

/**
 * A click in its window opens a popup far beyond the lower right corner of the page. The compositor
 * may move it back.
 */
export function buildPopupFarAwayGuestWasm(): Promise<Uint8Array> {
  const rules = [
    positionerReq(XdgPositionerRequest.SetOffset, [FAR_AWAY, FAR_AWAY]),
    mayDo(SlideX | SlideY),
  ]
  return assembleShmGuest({
    title: 'waffle-wat-popup-far',
    steps: [
      { requests: [PATCH_COMMIT, BIND_POINTER] },
      { after: CLICK, requests: [openPopup({ rules })] },
      drawPopup,
    ],
  })
}

/**
 * Opens a popup. A click in its window unmaps the window, which opens again once the client hears
 * that the popup is gone.
 */
export function buildPopupLeftBehindGuestWasm(): Promise<Uint8Array> {
  const { surface, xdg, buffer } = WINDOW
  return assembleShmGuest({
    title: 'waffle-wat-popup-left',
    steps: [
      { requests: [PATCH_COMMIT, BIND_POINTER, openPopup()] },
      drawPopup,
      { after: CLICK, requests: [draw(surface, null)] },
      {
        after: { object: POPUP.role, opcode: XdgPopupEvent.PopupDone },
        requests: [popupReq(XdgPopupRequest.Destroy, []), commit(surface)],
      },
      {
        after: configured(xdg),
        acks: true,
        requests: [ackConfigure(xdg), draw(surface, buffer)],
      },
    ],
  })
}

/** Hides its window, and opens it again along with a popup that has its configure first. */
export function buildPopupFirstGuestWasm(): Promise<Uint8Array> {
  const { surface, xdg, buffer } = WINDOW
  return assembleShmGuest({
    title: 'waffle-wat-popup-first',
    steps: [
      // A configure for the old window can follow its frame callback. Drain it before reopening
      // on the same xdg_surface, so the next configure belongs to the new window.
      { requests: [PATCH_COMMIT, draw(surface, null), SYNC] },
      { after: SYNCED, requests: [commit(surface)] },
      { after: configured(xdg), acks: true, requests: [ackConfigure(xdg), openPopup()] },
      {
        after: configured(POPUP.xdg),
        acks: true,
        requests: [
          ackConfigure(POPUP.xdg),
          createBuffer(POPUP.buffer, POPUP_SIZE, Colour.Blue),
          draw(surface, buffer),
          draw(POPUP.surface, POPUP.buffer),
        ],
      },
    ],
  })
}

/** A click in its window opens a menu. The client does nothing when the menu is dismissed. */
export function buildMenuGuestWasm(): Promise<Uint8Array> {
  return assembleShmGuest({
    title: 'waffle-wat-menu',
    steps: [
      { requests: [PATCH_COMMIT, BIND_POINTER, createPopup()] },
      {
        after: CLICK,
        grabs: true,
        requests: [popupReq(XdgPopupRequest.Grab, [SEAT, 0]), commit(POPUP.surface)],
      },
      drawPopup,
    ],
  })
}

/** A menu at the window origin. Its submenu accepts a second configure when the page shrinks. */
export function buildReactiveMenuGuestWasm(): Promise<Uint8Array> {
  const corner = ({ positioner }: PopupIds) => [
    positionerReq(XdgPositionerRequest.SetAnchor, [XdgPositionerAnchor.TopLeft], positioner),
    positionerReq(XdgPositionerRequest.SetGravity, [XdgPositionerGravity.BottomRight], positioner),
  ]
  const { positioner, xdg, surface } = SUBMENU
  const rules = corner(SUBMENU).concat(
    positionerReq(XdgPositionerRequest.SetOffset, [POPUP_SIZE, POPUP_SIZE], positioner),
    positionerReq(XdgPositionerRequest.SetReactive, [], positioner),
    mayDo(SlideX | SlideY, positioner),
  )
  const submenu = openPopup({ ids: SUBMENU, parent: POPUP.xdg, rules })
  return assembleShmGuest({
    title: 'waffle-reactive-menu',
    withFirstFrame: [openPopup({ rules: corner(POPUP) })],
    steps: [
      drawPopupWith(POPUP, [submenu]),
      drawPopupWith(SUBMENU),
      { after: configured(xdg), acks: true, requests: [ackConfigure(xdg), commit(surface)] },
    ],
  })
}
