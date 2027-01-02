import { WindowKind, WmCommandKind } from '../../wm'
import { matchesApp, Panel, pinned } from '../contracts'
import { taskChoices, desktopChoices, windowChoices, type Row } from '../context-actions'
import { appIcons, taskIcon } from '../icons'
import type { WindowTarget } from '../actions'
import type { Task } from '../tasks'
import type { Desktop } from '../shell'

export interface Context {
  point: { x: number; y: number }
  icon?: string
  target?: WindowTarget
  label: string
  choices: readonly Row[]
}

const INSET = 8
const GAP = 4

function windowContext(d: Desktop, target: Element) {
  const frame = target.closest<HTMLElement>('.wos-win[data-window-id]')
  const id = frame?.dataset.windowId
  const w = id && d.wm.engine.frame.get().windows.get(id)
  if (!w || !w.visible || w.output !== d.spaces.current().id) return
  const mount = d.wm.views.mountOf(w.id)
  const selected = d.spaces.capture(w.id)
  if (!mount || !frame?.contains(mount) || !selected.current()) return
  const inClient = mount.contains(target)
  if (!inClient && !target.closest('.wos-win-bar')) return
  if (inClient) {
    if (w.kind === WindowKind.Wayland) return
    const selection = d.doc.getSelection()
    if (selection && !selection.isCollapsed && mount.contains(selection.anchorNode)) return
  }
  // Title bar controls and touch can open a menu without a preceding WM focus command.
  if (d.wm.engine.focusedId !== w.id) {
    d.spaces.run({ kind: WmCommandKind.Focus, id: w.id })
    if (!selected.current() || d.wm.engine.focusedId !== w.id) return
  }
  const app = pinned.find((name) => matchesApp(w, name))
  return {
    icon: app && appIcons[app],
    label: app ?? w.label,
    target: selected,
    choices: windowChoices(d, w),
  }
}

function actions(d: Desktop, target: Element, task?: Task) {
  if (task)
    return {
      icon: taskIcon(task.app),
      label: task.label,
      choices: taskChoices(d, task),
    }
  if (target === d.stage || target.closest('.desktop-strip'))
    return { label: 'Desktop', choices: desktopChoices(d) }
  return windowContext(d, target)
}

function menuPoint(e: MouseEvent, target: Element) {
  if (e.clientX || e.clientY) return { x: e.clientX, y: e.clientY }
  const host = target.getBoundingClientRect()
  return { x: host.left + host.width / 2, y: host.top }
}

export function openContext(d: Desktop, e: MouseEvent, task?: Task) {
  if (e.defaultPrevented || d.doc.pointerLockElement) return
  // A task button adopted by the popup keeps the opener's Element prototype.
  const target = e.target as Element | null
  if (target?.nodeType !== Node.ELEMENT_NODE || target.ownerDocument !== d.doc) return
  if (target.closest('input, textarea, select, [contenteditable], a[href]')) return
  const panel = d.activePanel()
  if (panel && panel !== Panel.Context) return
  const menu = actions(d, target, task)
  if (!menu) return
  e.preventDefault()
  if (!menu.choices.length) return d.dismiss()
  d.show(Panel.Context, { point: menuPoint(e, target), ...menu })
}

function align(point: number, size: number, start: number, end: number) {
  const limit = end - size
  const preferred = point + GAP > limit ? point - size - GAP : point + GAP
  return Math.max(start, Math.min(preferred, limit))
}

export function position(menu: HTMLElement, stage: HTMLElement, { point }: Context) {
  const host = menu.parentElement!.getBoundingClientRect()
  const area = stage.getBoundingClientRect()
  // Keep both bars available for the next press, including on short and embedded desktops.
  menu.style.maxHeight = Math.max(0, area.height - 2 * GAP) + 'px'
  const x = align(point.x, menu.offsetWidth, area.left + INSET, area.right - INSET)
  const y = align(point.y, menu.offsetHeight, area.top + GAP, area.bottom - GAP)
  menu.style.left = x - host.left + 'px'
  menu.style.top = y - host.top + 'px'
}
