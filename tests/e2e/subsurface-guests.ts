import {
  InterfaceName,
  WlBufferEvent,
  WlCompositorRequest,
  WlPointerEvent,
  WlSeatRequest,
  WlShmFormat,
  WlShmPoolRequest,
  WlSubcompositorRequest,
  WlSubsurfaceRequest,
  WlSurfaceRequest,
  WlTouchEvent,
  XdgPopupRequest,
  XdgPositionerRequest,
  XdgSurfaceEvent,
  XdgSurfaceRequest,
  XdgToplevelRequest,
  XdgWmBaseRequest,
} from '../../src/compositor/index'
import { bindWaylandGlobal, concatWaylandBytes, encodeWaylandReq } from '../wayland-helpers'
import {
  assembleShmGuest,
  PATCH_COMMIT,
  surfaceReq,
  SYNC,
  SYNCED,
  type GuestStep,
} from './wayland-client'

/** The globals and the first window come from `assembleShmGuest`. */
const COMPOSITOR = 3
const WM_BASE = 5
const SUBCOMPOSITOR = 6
const SEAT = 7
const POINTER = 8
const TOUCH = 9
const POOL = 20
const WINDOW = { surface: 10, xdg: 11, role: 12, buffer: 21 } as const
const CHILD = { surface: 13, subsurface: 14, buffer: 23 } as const
const GRANDCHILD = { surface: 15, subsurface: 16, buffer: 24 } as const
const OTHER_WINDOW = { surface: 40, xdg: 41, role: 42, buffer: 43 } as const
const POPUP = { surface: 50, xdg: 51, role: 52, buffer: 53, positioner: 54 } as const

/** The size of a guest's windows. */
export const PICTURE_SIZE = 64
const BYTES_PER_PIXEL = 4
/** Where a buffer of one colour begins in the window's picture, a red patch on blue. */
const Colour = { Blue: 0, Red: (16 * PICTURE_SIZE + 16) * BYTES_PER_PIXEL } as const

const BIND_SUBCOMPOSITOR = bindWaylandGlobal(2, InterfaceName.WlSubcompositor, 1, SUBCOMPOSITOR)
const BIND_POINTER = concatWaylandBytes([
  bindWaylandGlobal(6, InterfaceName.WlSeat, 7, SEAT),
  encodeWaylandReq(SEAT, InterfaceName.WlSeat, WlSeatRequest.GetPointer, [POINTER]),
])
const GET_TOUCH = encodeWaylandReq(SEAT, InterfaceName.WlSeat, WlSeatRequest.GetTouch, [TOUCH])
/** The test goes on with the guest by clicking in one of its windows. */
const CLICK = { object: POINTER, opcode: WlPointerEvent.Button }
const released = (buffer: number) => ({ object: buffer, opcode: WlBufferEvent.Release })
const configured = (xdg: number) => ({ object: xdg, opcode: XdgSurfaceEvent.Configure })

const subsurfaceReq = (id: number, opcode: number, args: readonly number[] = []) =>
  encodeWaylandReq(id, InterfaceName.WlSubsurface, opcode, args)
const createSurface = (id: number) =>
  encodeWaylandReq(COMPOSITOR, InterfaceName.WlCompositor, WlCompositorRequest.CreateSurface, [id])
const getSubsurface = (id: number, surface: number, parent: number) =>
  encodeWaylandReq(
    SUBCOMPOSITOR,
    InterfaceName.WlSubcompositor,
    WlSubcompositorRequest.GetSubsurface,
    [id, surface, parent],
  )
const place = (id: number, x: number, y: number) =>
  subsurfaceReq(id, WlSubsurfaceRequest.SetPosition, [x, y])
const commit = (surface: number) => surfaceReq(surface, WlSurfaceRequest.Commit)
const createBuffer = (id: number, size: number, colour: number) =>
  encodeWaylandReq(POOL, InterfaceName.WlShmPool, WlShmPoolRequest.CreateBuffer, [
    id,
    colour,
    size,
    size,
    PICTURE_SIZE * BYTES_PER_PIXEL,
    WlShmFormat.Xrgb8888,
  ])
/** Draws a whole buffer, or unmaps the surface without one. */
const draw = (surface: number, buffer: number | null) =>
  concatWaylandBytes([
    surfaceReq(surface, WlSurfaceRequest.Attach, [buffer ?? 0, 0, 0]),
    surfaceReq(surface, WlSurfaceRequest.DamageBuffer, [0, 0, PICTURE_SIZE, PICTURE_SIZE]),
    commit(surface),
  ])
const xdgSurfaceReq = (id: number, opcode: number, args: readonly number[] = []) =>
  encodeWaylandReq(id, InterfaceName.XdgSurface, opcode, args)
/** The serial is filled in when the guest runs. */
const ackConfigure = (xdg: number) => xdgSurfaceReq(xdg, XdgSurfaceRequest.AckConfigure, [0])

interface XdgIds {
  readonly surface: number
  readonly xdg: number
  readonly role: number
}

const openToplevel = ({ surface, xdg, role }: XdgIds) =>
  concatWaylandBytes([
    encodeWaylandReq(WM_BASE, InterfaceName.XdgWmBase, XdgWmBaseRequest.GetXdgSurface, [
      xdg,
      surface,
    ]),
    xdgSurfaceReq(xdg, XdgSurfaceRequest.GetToplevel, [role]),
    commit(surface),
  ])
const destroyToplevel = ({ xdg, role }: XdgIds) =>
  concatWaylandBytes([
    encodeWaylandReq(role, InterfaceName.XdgToplevel, XdgToplevelRequest.Destroy),
    xdgSurfaceReq(xdg, XdgSurfaceRequest.Destroy),
  ])

interface GuestSubsurface {
  readonly surface: number
  readonly subsurface: number
  readonly parent: number
  readonly buffer: number
  readonly size: number
  readonly colour?: number
  /** Where it goes in its parent, the top left corner when absent. */
  readonly position?: readonly [number, number]
  readonly belowParent?: boolean
}

/** Creates a synchronized subsurface. Its first frame shows with its parent's next commit. */
function createSubsurface(sub: GuestSubsurface): Uint8Array {
  const { surface, subsurface, parent, buffer, size, colour = Colour.Blue } = sub
  const [x, y] = sub.position ?? [0, 0]
  const below = subsurfaceReq(subsurface, WlSubsurfaceRequest.PlaceBelow, [parent])
  return concatWaylandBytes([
    createSurface(surface),
    getSubsurface(subsurface, surface, parent),
    place(subsurface, x, y),
    sub.belowParent ? below : new Uint8Array(),
    createBuffer(buffer, size, colour),
    draw(surface, buffer),
  ])
}

/** What the window is called once its client has drawn everything. */
export const DRAWN_TITLE = 'all-drawn'

/**
 * Draws a blue subsurface at (40, 30) again and again, as fast as the compositor takes it, and
 * then once in red. A synchronized one shows with a commit of the window each time.
 */
export function buildFastSubsurfaceGuestWasm(
  frames: number,
  isSynchronized: boolean,
): Promise<Uint8Array> {
  const redBuffer = 25
  const child = { ...CHILD, parent: WINDOW.surface, size: 16, position: [40, 30] } as const
  const setMode = isSynchronized ? WlSubsurfaceRequest.SetSync : WlSubsurfaceRequest.SetDesync
  const frameOf = (buffer: number) =>
    [draw(CHILD.surface, buffer)].concat(isSynchronized ? commit(WINDOW.surface) : [])
  return assembleShmGuest({
    title: 'waffle-wat-fast',
    steps: [
      {
        requests: [
          BIND_SUBCOMPOSITOR,
          createSubsurface(child),
          createBuffer(redBuffer, child.size, Colour.Red),
          PATCH_COMMIT,
        ],
      },
      // A display sync can finish while the first pixels are still being read. Buffer release
      // means the worker has sent them to the page and can read the first frame of the burst.
      { after: released(CHILD.buffer), requests: [subsurfaceReq(CHILD.subsurface, setMode), SYNC] },
      { after: SYNCED, requests: frameOf(CHILD.buffer).concat(SYNC), times: frames },
      {
        after: SYNCED,
        requests: frameOf(redBuffer).concat(
          encodeWaylandReq(WINDOW.role, InterfaceName.XdgToplevel, XdgToplevelRequest.SetTitle, [
            DRAWN_TITLE,
          ]),
        ),
      },
    ],
  })
}

/** When the guest sends its subsurface unmap, relative to the commit that shows the subsurface. */
export const UnmapTiming = {
  /** In the same socket write as the commit. */
  SameWrite: 'same-write',
  /** In the next socket write, while the compositor may still read the commit's pixels. */
  NextWrite: 'next-write',
  /** Once the compositor has read the commit and presents it. */
  OnRelease: 'on-release',
} as const

export type UnmapTimingValue = (typeof UnmapTiming)[keyof typeof UnmapTiming]

/** Its red patch is one commit with a new subsurface, which it unmaps at `timing`. */
export function buildSubsurfaceUnmapGuestWasm(timing: UnmapTimingValue): Promise<Uint8Array> {
  const show = [
    BIND_SUBCOMPOSITOR,
    createSubsurface({ ...CHILD, parent: WINDOW.surface, size: 16 }),
    PATCH_COMMIT,
  ]
  const unmap = [
    subsurfaceReq(CHILD.subsurface, WlSubsurfaceRequest.SetDesync),
    draw(CHILD.surface, null),
  ]
  const steps: Record<UnmapTimingValue, readonly GuestStep[]> = {
    [UnmapTiming.SameWrite]: [{ requests: show.concat(unmap) }],
    [UnmapTiming.NextWrite]: [{ requests: show }, { requests: unmap }],
    [UnmapTiming.OnRelease]: [
      { requests: show },
      { requests: unmap, after: released(CHILD.buffer) },
    ],
  }
  return assembleShmGuest({ title: 'waffle-wat-subsurface', steps: steps[timing] })
}

/**
 * Its red patch is one commit with a new subsurface at `x`, `y`, which it hides and draws again
 * while the compositor presents that commit. The window commits no more.
 */
export function buildSubsurfaceReshowGuestWasm(x: number, y: number): Promise<Uint8Array> {
  const child = { ...CHILD, parent: WINDOW.surface, size: 16, position: [x, y] } as const
  return assembleShmGuest({
    title: 'waffle-wat-reshow',
    steps: [
      { requests: [BIND_SUBCOMPOSITOR, createSubsurface(child), PATCH_COMMIT] },
      {
        after: released(CHILD.buffer),
        requests: [
          subsurfaceReq(CHILD.subsurface, WlSubsurfaceRequest.SetDesync),
          draw(CHILD.surface, null),
          draw(CHILD.surface, CHILD.buffer),
        ],
      },
    ],
  })
}

/** Draws its window and a subsurface in one commit, then destroys the window and exits. */
export function buildCloseMidRevisionGuestWasm(): Promise<Uint8Array> {
  const child = { ...CHILD, parent: WINDOW.surface, size: 16 }
  return assembleShmGuest({
    title: 'waffle-wat-close',
    steps: [
      { requests: [BIND_SUBCOMPOSITOR, createSubsurface(child), PATCH_COMMIT] },
      {
        after: released(CHILD.buffer),
        requests: [destroyToplevel(WINDOW), surfaceReq(WINDOW.surface, WlSurfaceRequest.Destroy)],
      },
    ],
    closesWith: null,
  })
}

/** What a guest destroys to take its subsurface away. */
export const Removal = { Role: 'role', Surface: 'surface' } as const
export type RemovalValue = (typeof Removal)[keyof typeof Removal]

/** Shows a red subsurface at (40, 30), and destroys it on a click. The window commits no more. */
export function buildSubsurfaceRemovalGuestWasm(removal: RemovalValue): Promise<Uint8Array> {
  const child = { ...CHILD, parent: WINDOW.surface, size: 16, colour: Colour.Red } as const
  const destroy: Record<RemovalValue, Uint8Array> = {
    [Removal.Role]: subsurfaceReq(CHILD.subsurface, WlSubsurfaceRequest.Destroy),
    [Removal.Surface]: surfaceReq(CHILD.surface, WlSurfaceRequest.Destroy),
  }
  return assembleShmGuest({
    title: 'waffle-wat-removal',
    steps: [
      {
        requests: [
          BIND_SUBCOMPOSITOR,
          BIND_POINTER,
          createSubsurface({ ...child, position: [40, 30] }),
          PATCH_COMMIT,
        ],
      },
      { after: CLICK, requests: [destroy[removal]] },
    ],
  })
}

/** Where a subsurface lies that is outside its window's own surface, and its first size. */
export const OUTLYING = { x: 200, y: -40, size: 8 } as const

/**
 * Shows a red desynchronized subsurface to the top right of the window's own surface. A click
 * makes it twice as large, and scrolling ends its role. The window itself commits only once and
 * never says what its geometry is.
 */
export function buildOutgrowingSubsurfaceGuestWasm(): Promise<Uint8Array> {
  const child = { ...CHILD, parent: WINDOW.surface, colour: Colour.Red } as const
  const largeBuffer = 25
  return assembleShmGuest({
    title: 'waffle-wat-outgrow',
    steps: [
      {
        requests: [
          BIND_SUBCOMPOSITOR,
          BIND_POINTER,
          createSubsurface({ ...child, size: OUTLYING.size, position: [OUTLYING.x, OUTLYING.y] }),
          subsurfaceReq(CHILD.subsurface, WlSubsurfaceRequest.SetDesync),
          PATCH_COMMIT,
        ],
      },
      {
        after: CLICK,
        requests: [
          createBuffer(largeBuffer, 2 * OUTLYING.size, Colour.Red),
          draw(CHILD.surface, largeBuffer),
        ],
      },
      {
        after: { object: POINTER, opcode: WlPointerEvent.Axis },
        requests: [subsurfaceReq(CHILD.subsurface, WlSubsurfaceRequest.Destroy)],
      },
    ],
  })
}

/**
 * Shows a red subsurface at (40, 30), and ends its role when a button is pressed. Once the pointer
 * leaves that surface, it shows a red one at (8, 40).
 */
export function buildHeldSubsurfaceGuestWasm(): Promise<Uint8Array> {
  const child = { parent: WINDOW.surface, size: 16, colour: Colour.Red }
  return assembleShmGuest({
    title: 'waffle-wat-held',
    steps: [
      {
        requests: [
          BIND_SUBCOMPOSITOR,
          BIND_POINTER,
          createSubsurface({ ...CHILD, ...child, position: [40, 30] }),
          PATCH_COMMIT,
        ],
      },
      {
        after: CLICK,
        requests: [subsurfaceReq(CHILD.subsurface, WlSubsurfaceRequest.Destroy)],
      },
      {
        after: { object: POINTER, opcode: WlPointerEvent.Leave },
        requests: [
          createSubsurface({ ...GRANDCHILD, ...child, position: [8, 40] }),
          commit(WINDOW.surface),
        ],
      },
    ],
  })
}

/**
 * Its red patch is one commit with a blue subsurface at (32, 8) and, below that and hidden by it,
 * a red subsurface of the subsurface. A click raises the red one.
 */
export function buildNestedSubsurfaceGuestWasm(): Promise<Uint8Array> {
  const child = { ...CHILD, parent: WINDOW.surface, size: 24, position: [32, 8] } as const
  const grandchild = { ...GRANDCHILD, parent: CHILD.surface, size: 12, colour: Colour.Red }
  return assembleShmGuest({
    title: 'waffle-wat-nested',
    steps: [
      {
        requests: [
          BIND_SUBCOMPOSITOR,
          BIND_POINTER,
          createSubsurface(child),
          createSubsurface({ ...grandchild, position: [4, 4], belowParent: true }),
          commit(CHILD.surface),
          PATCH_COMMIT,
        ],
      },
      {
        after: CLICK,
        requests: [
          subsurfaceReq(GRANDCHILD.subsurface, WlSubsurfaceRequest.PlaceAbove, [CHILD.surface]),
          commit(CHILD.surface),
          commit(WINDOW.surface),
        ],
      },
    ],
  })
}

const POPUP_SIZE = 48
const positionerReq = (opcode: number, args: readonly number[]) =>
  encodeWaylandReq(POPUP.positioner, InterfaceName.XdgPositioner, opcode, args)

/** Its surface gets a frame once the popup's configure is acknowledged. */
function openPopup(): Uint8Array {
  const { positioner, surface, xdg, role } = POPUP
  const wmBaseReq = (opcode: number, args: readonly number[]) =>
    encodeWaylandReq(WM_BASE, InterfaceName.XdgWmBase, opcode, args)
  return concatWaylandBytes([
    wmBaseReq(XdgWmBaseRequest.CreatePositioner, [positioner]),
    positionerReq(XdgPositionerRequest.SetSize, [POPUP_SIZE, POPUP_SIZE]),
    positionerReq(XdgPositionerRequest.SetAnchorRect, [0, 0, 1, 1]),
    createSurface(surface),
    wmBaseReq(XdgWmBaseRequest.GetXdgSurface, [xdg, surface]),
    xdgSurfaceReq(xdg, XdgSurfaceRequest.GetPopup, [role, WINDOW.xdg, positioner]),
    commit(surface),
  ])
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
  const { positioner, surface, xdg, role, buffer } = POPUP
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
          encodeWaylandReq(role, InterfaceName.XdgPopup, XdgPopupRequest.Reposition, [
            positioner,
            token,
          ]),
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

/** What makes a guest move its subsurface. */
export const MovesOn = {
  Click: CLICK,
  Touch: { object: TOUCH, opcode: WlTouchEvent.Down },
} as const

/**
 * Opens a second window beside the first, which has a red subsurface at (40, 30). The event
 * moves the subsurface to (4, 6) in the second window, without a new frame for it. Once a touch
 * ends, the first window shows another red one at (8, 40).
 */
export function buildSubsurfaceMoveGuestWasm(
  event: (typeof MovesOn)[keyof typeof MovesOn],
): Promise<Uint8Array> {
  const child = { ...CHILD, parent: WINDOW.surface, size: 16, colour: Colour.Red } as const
  const { surface, xdg, buffer } = OTHER_WINDOW
  const newRole = 17
  return assembleShmGuest({
    title: 'waffle-wat-move',
    steps: [
      {
        requests: [
          BIND_SUBCOMPOSITOR,
          BIND_POINTER,
          GET_TOUCH,
          createSubsurface({ ...child, position: [40, 30] }),
          PATCH_COMMIT,
          createSurface(surface),
          openToplevel(OTHER_WINDOW),
        ],
      },
      {
        after: configured(xdg),
        acks: true,
        requests: [
          ackConfigure(xdg),
          createBuffer(buffer, PICTURE_SIZE, Colour.Blue),
          draw(surface, buffer),
        ],
      },
      {
        after: event,
        requests: [
          subsurfaceReq(CHILD.subsurface, WlSubsurfaceRequest.Destroy),
          getSubsurface(newRole, CHILD.surface, surface),
          place(newRole, 4, 6),
          commit(surface),
        ],
      },
      {
        after: { object: TOUCH, opcode: WlTouchEvent.Up },
        requests: [
          createSubsurface({ ...child, ...GRANDCHILD, position: [8, 40] }),
          commit(WINDOW.surface),
        ],
      },
    ],
  })
}

/**
 * Draws a blue desynchronized subsurface before the window has placed it at (40, 30). A click
 * draws it red while it is synchronized, then desynchronizes it. The window commits once, without
 * damage.
 */
export function buildDesynchronizedSubsurfaceGuestWasm(): Promise<Uint8Array> {
  const redBuffer = 25
  const { surface, subsurface, buffer } = CHILD
  return assembleShmGuest({
    title: 'waffle-wat-desync',
    steps: [
      {
        requests: [
          BIND_SUBCOMPOSITOR,
          BIND_POINTER,
          createSurface(surface),
          getSubsurface(subsurface, surface, WINDOW.surface),
          place(subsurface, 40, 30),
          subsurfaceReq(subsurface, WlSubsurfaceRequest.SetDesync),
          createBuffer(buffer, 16, Colour.Blue),
          draw(surface, buffer),
        ],
      },
      { after: released(buffer), requests: [commit(WINDOW.surface)] },
      {
        after: CLICK,
        requests: [
          subsurfaceReq(subsurface, WlSubsurfaceRequest.SetSync),
          createBuffer(redBuffer, 16, Colour.Red),
          draw(surface, redBuffer),
          subsurfaceReq(subsurface, WlSubsurfaceRequest.SetDesync),
        ],
      },
    ],
  })
}

/**
 * On a click it hides its window the way GTK does, by destroying the role objects and keeping the
 * surface, and shows it again at once with new ones. The subsurface at (40, 30) stays as it is.
 */
export function buildWindowReopenGuestWasm(): Promise<Uint8Array> {
  const child = { ...CHILD, parent: WINDOW.surface, size: 16, colour: Colour.Red } as const
  const reopened = { surface: WINDOW.surface, xdg: 18, role: 19 }
  return assembleShmGuest({
    title: 'waffle-wat-reopen',
    steps: [
      {
        requests: [
          BIND_SUBCOMPOSITOR,
          BIND_POINTER,
          createSubsurface({ ...child, position: [40, 30] }),
          PATCH_COMMIT,
        ],
      },
      {
        after: CLICK,
        requests: [destroyToplevel(WINDOW), draw(WINDOW.surface, null), openToplevel(reopened)],
      },
      {
        after: configured(reopened.xdg),
        acks: true,
        requests: [ackConfigure(reopened.xdg), draw(WINDOW.surface, WINDOW.buffer)],
      },
    ],
    closesWith: reopened.role,
  })
}
