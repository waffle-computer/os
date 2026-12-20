import { WindowKind, type WindowRect } from '../contract'
import type { AddWindowCommand } from './commands'
import { computeWorkArea, LayoutConst, sameRect, type Size } from './geometry'
import { frameHeight } from './layout-fill'
import type { WmFrame } from './frame'
import type { OutputState } from './outputs'
import { MAIN_OUTPUT } from './model'
import type { WmState } from './state'

function fits(size: number, min = 0, max = 0): boolean {
  return Number.isSafeInteger(size) && size > 0 && size >= min && (!max || size <= max)
}

export function stageColdWindow(state: WmState, command: AddWindowCommand): WmState | null {
  const { committed, requested, contentConstraints: limits, focus = true } = command
  if (
    !committed ||
    command.windowKind !== WindowKind.Wayland ||
    (command.parentId !== undefined && command.parentId !== null)
  )
    return null
  if ((command.output ?? MAIN_OUTPUT) !== MAIN_OUTPUT || state.main.viewport.scale !== 1)
    return null
  if (requested?.fullscreen || requested?.maximized || requested?.minimized) return null
  const { width, height } = committed
  if (!fits(width, limits?.minWidth, limits?.maxWidth)) return null
  if (!fits(height, limits?.minHeight, limits?.maxHeight)) return null
  const clients = Array.from(state.windows.values()).filter(
    (win) => win.kind === WindowKind.Wayland,
  )
  if (focus && clients.length) return null
  if (!focus && (clients.length !== 1 || clients[0]?.id !== state.frontId)) return null
  const rect = fixedRect(state, state.main, committed, focus)
  if (!rect) return null
  const staged = state.forkFloating()
  const contentConstraints = {
    minWidth: width,
    maxWidth: width,
    minHeight: height,
    maxHeight: height,
  }
  if (!staged?.add({ ...command, contentConstraints })) return null
  staged.main.floating.setRect(command.id, rect)
  return staged
}

/** Both windows stay clear of each other's shadows, including on the return trip. */
function fixedRect(
  state: WmState,
  output: OutputState,
  { width, height }: Size,
  focus: boolean,
): WindowRect | null {
  if (output.viewport.scale !== 1) return null
  const work = computeWorkArea(output.viewport)
  const margin = LayoutConst.MinVisibleTitlePx
  const fullHeight = frameHeight(height, state.titleBarHeightPx)
  if (width + 2 * margin > work.width || fullHeight > work.height) return null
  const x = focus ? work.x + margin : work.x + work.width - margin - width
  const y = work.y + Math.floor((work.height - fullHeight) / 2)
  if (!focus && output.id === MAIN_OUTPUT) {
    const control = state.main.floating.getRect(state.frontId!)
    if (!control || control.x + control.width + margin > x) return null
  }
  return { x, y, width, height: fullHeight }
}

/** Only the unfocused fixed client may leave. Do not rescale or change anyone's focus. */
export function stageMove(state: WmState, before: WmFrame, id: string, output: string) {
  const win = state.windows.get(id)
  const control = before.focusedId && before.windows.get(before.focusedId)
  if (!win || win.kind !== WindowKind.Wayland || win.parentId || win.output === output) return null
  if (
    !control ||
    control.kind !== WindowKind.Wayland ||
    control.output !== MAIN_OUTPUT ||
    control.id === id
  )
    return null
  if (control.maximized || control.fullscreen || control.interacting || !control.visible)
    return null
  if (win.output !== MAIN_OUTPUT && output !== MAIN_OUTPUT) return null
  const current = before.windows.get(id)
  const { constraints, requested } = win
  if (!current?.visible || requested.fullscreen || requested.maximized || requested.minimized)
    return null
  const original = fixedRect(state, state.outputOf(win), win.committed, false)
  if (!original || !sameRect(original, current.rect)) return null
  if (
    constraints.minWidth !== original.width ||
    constraints.maxWidth !== original.width ||
    constraints.minHeight !== original.height ||
    constraints.maxHeight !== original.height
  )
    return null
  const staged = state.forkFloating()
  const to = staged?.outputs.get(output)
  if (!staged || !to || (output !== MAIN_OUTPUT && to.order.length)) return null
  const rect = fixedRect(staged, to, win.committed, false)
  if (!rect) return null
  staged.relocate(win, to)
  staged.main.floating.holdFront(output === MAIN_OUTPUT ? null : control)
  to.floating.setRect(id, rect)
  return staged
}
