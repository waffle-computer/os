import {
  InterfaceName,
  XdgPopupEvent,
  XdgPopupRequest,
  XdgPositionerConstraintAdjustment,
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
import { assembleShmGuest, PATCH_COMMIT, type GuestStep } from './wayland-client'

const POPUP = { surface: 50, xdg: 51, role: 52, buffer: 53, positioner: 54 } as const
export const POPUP_SIZE = 48
/** Further than any page is wide or high. */
const FAR_AWAY = 5000

const positionerReq = (opcode: number, args: readonly number[]) =>
  encodeWaylandReq(POPUP.positioner, InterfaceName.XdgPositioner, opcode, args)
const popupReq = (opcode: number, args: readonly number[]) =>
  encodeWaylandReq(POPUP.role, InterfaceName.XdgPopup, opcode, args)

/** Creates a popup by the positioner's rules, and those given. It opens with the next commit. */
function createPopup(...rules: readonly Uint8Array[]): Uint8Array {
  const { positioner, surface, xdg, role } = POPUP
  const wmBaseReq = (opcode: number, args: readonly number[]) =>
    encodeWaylandReq(WM_BASE, InterfaceName.XdgWmBase, opcode, args)
  return concatWaylandBytes([
    wmBaseReq(XdgWmBaseRequest.CreatePositioner, [positioner]),
    positionerReq(XdgPositionerRequest.SetSize, [POPUP_SIZE, POPUP_SIZE]),
    positionerReq(XdgPositionerRequest.SetAnchorRect, [0, 0, 1, 1]),
    ...rules,
    createSurface(surface),
    wmBaseReq(XdgWmBaseRequest.GetXdgSurface, [xdg, surface]),
    xdgSurfaceReq(xdg, XdgSurfaceRequest.GetPopup, [role, WINDOW.xdg, positioner]),
  ])
}

/** Its surface gets a frame once the popup's configure is acknowledged. */
const openPopup = (...rules: readonly Uint8Array[]) =>
  concatWaylandBytes([createPopup(...rules), commit(POPUP.surface)])

const drawPopup: GuestStep = {
  after: configured(POPUP.xdg),
  acks: true,
  requests: [
    ackConfigure(POPUP.xdg),
    createBuffer(POPUP.buffer, POPUP_SIZE, Colour.Blue),
    draw(POPUP.surface, POPUP.buffer),
  ],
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
  const { SlideX, SlideY } = XdgPositionerConstraintAdjustment
  const rules = [
    positionerReq(XdgPositionerRequest.SetOffset, [FAR_AWAY, FAR_AWAY]),
    positionerReq(XdgPositionerRequest.SetConstraintAdjustment, [SlideX | SlideY]),
  ]
  return assembleShmGuest({
    title: 'waffle-wat-popup-far',
    steps: [
      { requests: [PATCH_COMMIT, BIND_POINTER] },
      { after: CLICK, requests: [openPopup(...rules)] },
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
