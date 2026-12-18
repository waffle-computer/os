import { WlSubcompositorError, WlSubsurfaceError } from './protocol/enums'
import {
  assignSurfaceRole,
  clearSurfaceRoleObject,
  SurfaceRole,
  type PlacedSubsurface,
  type SubsurfaceStack,
  type SubsurfaceState,
  type SurfaceState,
} from './surface'
import { ProtocolError } from './wire'

/** Makes `surface` a subsurface of `parent`. It joins the top of the stack with the next commit. */
export function createSubsurface(
  subsurfaceId: number,
  surface: SurfaceState,
  parent: SurfaceState,
  subcompositorId: number,
  link: number,
): SubsurfaceState {
  if (surface === parent || isAncestorOf(surface, parent)) {
    throw new ProtocolError(
      subcompositorId,
      WlSubcompositorError.BadParent,
      'subsurface cannot be its own ancestor',
    )
  }
  assignSurfaceRole(
    surface,
    SurfaceRole.Subsurface,
    subsurfaceId,
    subcompositorId,
    WlSubcompositorError.BadSurface,
  )
  const sub: SubsurfaceState = {
    id: subsurfaceId,
    link,
    surface,
    parent,
    destroyed: false,
    synchronized: true,
    waiting: null,
  }
  surface.subsurface = sub
  const { below, above } = parent.requestedStack
  requestStack(parent, { below, above: above.concat({ sub, x: 0, y: 0 }) })
  return sub
}

function isAncestorOf(candidate: SurfaceState, descendant: SurfaceState): boolean {
  let cursor = descendant.subsurface?.parent ?? null
  while (cursor) {
    if (cursor === candidate) return true
    cursor = cursor.subsurface?.parent ?? null
  }
  return false
}

/** Order and places are part of the parent's next commit. */
function requestStack(parent: SurfaceState, stack: SubsurfaceStack): void {
  parent.requestedStack = stack
  parent.pending.stack = stack
}

export function setSubsurfacePosition(sub: SubsurfaceState, x: number, y: number): void {
  if (sub.destroyed) return
  const move = (placed: PlacedSubsurface) => (placed.sub === sub ? { sub, x, y } : placed)
  const { below, above } = sub.parent.requestedStack
  requestStack(sub.parent, { below: below.map(move), above: above.map(move) })
}

export function reorderSubsurface(
  sub: SubsurfaceState,
  sibling: SurfaceState,
  placeAbove: boolean,
): void {
  if (sub.destroyed) return
  const { parent } = sub
  const { below, above } = parent.requestedStack
  const own = below.concat(above).find((placed) => placed.sub === sub)
  const siblingSub = sibling.subsurface
  const isSibling = siblingSub?.parent === parent && siblingSub !== sub
  if (!own || (sibling !== parent && !isSibling)) {
    throw new ProtocolError(
      sub.id,
      WlSubsurfaceError.BadSurface,
      `surface ${sibling.id} is not a valid sibling of subsurface ${sub.id}`,
    )
  }
  const rest = withoutSubsurface(parent.requestedStack, sub)
  if (sibling === parent) {
    requestStack(parent, besideParent(rest, own, placeAbove))
    return
  }
  const insert = (list: readonly PlacedSubsurface[]) => {
    const at = list.findIndex((placed) => placed.sub === siblingSub)
    if (at < 0) return list
    return list.toSpliced(placeAbove ? at + 1 : at, 0, own)
  }
  requestStack(parent, { below: insert(rest.below), above: insert(rest.above) })
}

function besideParent(
  { below, above }: SubsurfaceStack,
  own: PlacedSubsurface,
  placeAbove: boolean,
): SubsurfaceStack {
  if (placeAbove) return { below, above: [own].concat(above) }
  return { below: below.concat(own), above }
}

function withoutSubsurface(stack: SubsurfaceStack, sub: SubsurfaceState): SubsurfaceStack {
  const stays = (placed: PlacedSubsurface) => placed.sub !== sub
  return { below: stack.below.filter(stays), above: stack.above.filter(stays) }
}

/** The surface is no subsurface any more, at once and whatever its parent has committed. */
export function removeSubsurface(sub: SubsurfaceState): void {
  const { parent, surface } = sub
  sub.destroyed = true
  surface.subsurface = null
  clearSurfaceRoleObject(surface, sub.id)
  parent.committedStack = withoutSubsurface(parent.committedStack, sub)
  parent.requestedStack = withoutSubsurface(parent.requestedStack, sub)
  if (parent.pending.stack) parent.pending.stack = parent.requestedStack
}

/** Every subsurface the client has put in the surface, committed or not. */
export function childrenOf(surface: SurfaceState): SubsurfaceState[] {
  const { below, above } = surface.requestedStack
  return below.concat(above).map((placed) => placed.sub)
}

/** Synchronized itself, or below a subsurface that is. */
export function isEffectivelySynchronized(surface: SurfaceState): boolean {
  let cursor: SurfaceState | null = surface
  while (cursor && cursor.subsurface && !cursor.subsurface.destroyed) {
    if (cursor.subsurface.synchronized) return true
    cursor = cursor.subsurface.parent
  }
  return false
}
