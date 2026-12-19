import {
  XdgPopupEvent,
  XdgPositionerConstraintAdjustment,
  XdgPositionerRequest,
} from '../../../src/compositor/index'
import type { FakeElement } from '../wm/fake-dom'
import type { PagePoint } from './host-harness'
import type { Page } from './page-harness'
import {
  CLIENT,
  commit,
  getPopup,
  getXdgSurface,
  Id,
  openPopupBy,
  positioner,
  WIDE,
} from './worker-client'

/** The popup's place when nothing is in its way: centred on the corner of its window. */
export const OPENED_AT: PagePoint = { x: -WIDE / 2, y: -WIDE / 2 }
export const PAGE = { width: 1280, height: 720 }
export const IN_THE_MIDDLE: PagePoint = { x: 300, y: 200 }

const { SlideX, SlideY } = XdgPositionerConstraintAdjustment
export const MAY_SLIDE = positioner(XdgPositionerRequest.SetConstraintAdjustment, [SlideX | SlideY])
export const REACTIVE = positioner(XdgPositionerRequest.SetReactive)

/** A popup next to the one that `openPopup` opens, by the same positioner. */
export const Submenu = { Surface: Id.Grandchild, Xdg: 60, Role: 61 } as const
/** Names the parent, which may be anything. The popup opens with the next commit. */
export const makeSubmenu = (parentXdg: number) => [
  getXdgSurface(Submenu.Xdg, Submenu.Surface),
  getPopup(Submenu.Xdg, Submenu.Role, parentXdg),
]
export const openSubmenu = (parentXdg: number) =>
  makeSubmenu(parentXdg).concat(commit(Submenu.Surface))
export const openSlidingPopup = openPopupBy(MAY_SLIDE)

export function eventsOf(page: Page, objectId: number, opcode: number): (readonly number[])[] {
  return page.gate
    .events(CLIENT)
    .filter((event) => event.objectId === objectId && event.opcode === opcode)
    .map(({ args }) => args)
}

/** Everywhere that the client was told its popup goes. */
export function toldPlaces(page: Page, role: number = Id.ChildRole): PagePoint[] {
  return eventsOf(page, role, XdgPopupEvent.Configure).map(([x, y]) => ({ x: x! | 0, y: y! | 0 }))
}

/** Puts the window there, and has the page tell the compositor that windows have moved. */
export async function moveWindow(page: Page, { x, y }: PagePoint): Promise<void> {
  const [window] = page.host.mounts.values()
  const element = window as unknown as FakeElement
  element.getBoundingClientRect = () => {
    const { windowDrift } = page.host
    return { left: x + windowDrift.x, top: y + windowDrift.y, width: WIDE, height: WIDE }
  }
  page.host.host.handleLayoutReported()
  await page.send()
}
