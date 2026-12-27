import { For, Show, onSettled } from 'solid-js'
import { WindowKind, WmCommandKind } from '../wm'
import { matchesApp, Panel, pinned } from './contracts'
import {
  taskChoices,
  desktopChoices,
  windowChoices,
  type Choice,
  type Row,
} from './context-actions'
import { appIcons, taskIcon } from './icons'
import type { WindowTarget } from './actions'
import type { Task } from './tasks'
import type { Desktop } from './shell'

export interface Context {
  point: { x: number; y: number }
  icon?: string
  target?: WindowTarget
  label: string
  choices: readonly Row[]
}

const Shortcut = {
  Up: 'context.up',
  Down: 'context.down',
  First: 'context.first',
  Last: 'context.last',
  Dismiss: 'context.dismiss',
} as const
const INSET = 8
const GAP = 4
const OUTSIDE_TAB_ORDER = -1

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
  if (d.wm.engine.focusedId !== w.id) d.spaces.run({ kind: WmCommandKind.Focus, id: w.id })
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
  const target = e.target
  if (
    e.defaultPrevented ||
    d.doc.pointerLockElement ||
    !(target instanceof d.doc.defaultView!.Element)
  )
    return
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

function position(menu: HTMLElement, stage: HTMLElement, { point }: Context) {
  const host = menu.parentElement!.getBoundingClientRect()
  const area = stage.getBoundingClientRect()
  // Keep both bars available for the next press, including on short and embedded desktops.
  menu.style.maxHeight = Math.max(0, area.height - 2 * GAP) + 'px'
  const x = align(point.x, menu.offsetWidth, area.left + INSET, area.right - INSET)
  const y = align(point.y, menu.offsetHeight, area.top + GAP, area.bottom - GAP)
  menu.style.left = x - host.left + 'px'
  menu.style.top = y - host.top + 'px'
}

function navigation(d: Desktop, menu: HTMLElement, dismiss: () => void) {
  const items = Array.from(menu.querySelectorAll('button'))
  const focus = (index: number) => items.at(index % items.length)?.focus()
  const step = (offset: number) => focus(items.findIndex((n) => n === d.doc.activeElement) + offset)
  const keys = d.wm.keys.scope(menu, {
    bindings: [
      { keys: 'ArrowUp', command: Shortcut.Up },
      { keys: 'ArrowDown', command: Shortcut.Down },
      { keys: 'Home', command: Shortcut.First },
      { keys: 'End', command: Shortcut.Last },
      { keys: 'Tab', command: Shortcut.Dismiss },
      { keys: 'Shift+Tab', command: Shortcut.Dismiss },
    ],
    commands: {
      [Shortcut.Up]: () => step(-1),
      [Shortcut.Down]: () => step(1),
      [Shortcut.First]: () => focus(0),
      [Shortcut.Last]: () => focus(-1),
      [Shortcut.Dismiss]: dismiss,
    },
  })
  items[0]?.focus({ preventScroll: true })
  return keys.dispose
}

export function ContextMenu({ desktop: d, context }: { desktop: Desktop; context: Context }) {
  let menu!: HTMLElement
  const current = () => d.hasContext(context)
  const dismiss = () => {
    if (current()) d.dismiss()
  }
  onSettled(() => {
    if (!current()) return
    const place = () => {
      if (current()) position(menu, d.stage, context)
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(d.stage)
    observer.observe(menu)
    const release = navigation(d, menu, dismiss)
    const view = d.doc.defaultView!
    view.addEventListener('blur', dismiss)
    view.addEventListener('resize', dismiss)
    return () => {
      view.removeEventListener('blur', dismiss)
      view.removeEventListener('resize', dismiss)
      observer.disconnect()
      release()
    }
  })

  function item(choice: Choice, split = false) {
    const Icon = choice.icon
    return (
      <>
        <Show when={choice.separate}>
          <hr />
        </Show>
        <button
          role='menuitem'
          aria-label={choice.title}
          aria-description={choice.hint}
          tabindex={OUTSIDE_TAB_ORDER}
          onClick={() => d.pickContext(context, choice)}
        >
          <Icon size={split ? 19 : 16} />
          <span>{split ? choice.title.split(' ')[0] : choice.title}</span>
          <Show when={choice.hint}>
            <small>{choice.hint}</small>
          </Show>
        </button>
      </>
    )
  }
  function row(entry: Row) {
    if (!('halves' in entry)) return item(entry)
    return (
      <>
        <div role='group' aria-label='Snap window' class='context-snap'>
          <For each={entry.halves}>{(choice) => item(choice, true)}</For>
        </div>
        <hr />
      </>
    )
  }
  return (
    <section
      class='desktop-menu context-menu'
      ref={(n) => {
        menu = n
      }}
      role='menu'
      aria-label={context.label}
    >
      <Show when={context.icon}>
        <h3>
          <img src={context.icon} alt='' />
          <bdi>{context.label}</bdi>
        </h3>
      </Show>
      <For each={context.choices}>{row}</For>
    </section>
  )
}
