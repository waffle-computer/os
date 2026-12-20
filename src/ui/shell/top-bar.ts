import { LAYOUT_CYCLE, LayoutMode, withShortcut, type LayoutModeValue } from '../../wm'
import type { DesktopDestination, DesktopModel, TopBarBuilder } from './parts'

const LAYOUT_LABELS: Readonly<Record<LayoutModeValue, string>> = {
  [LayoutMode.Floating]: 'Float',
  [LayoutMode.Scrolling]: 'Scroll',
  [LayoutMode.Tiling]: 'Tile',
}

export const TopBarAction = {
  Launcher: 'launcher',
  NewTerminal: 'new-terminal',
  Console: 'console',
  ConfirmClipboard: 'confirm-clipboard',
  ExitFullscreen: 'exit-fullscreen',
  Layout: 'layout',
  /** The phone's app pill: the front app and how many are open, opening the overview. */
  Overview: 'overview',
} as const

const ACTIVE_CLASS = 'is-active'
const ARIA_PRESSED = 'aria-pressed'
const ARIA_EXPANDED = 'aria-expanded'

function toggle(button: HTMLButtonElement, attribute: string, active: boolean) {
  button.classList.toggle(ACTIVE_CLASS, active)
  button.setAttribute(attribute, String(active))
}

function button(doc: Document, action: string, label: string, className: string) {
  const el = doc.createElement('button')
  el.type = 'button'
  el.className = `wos-top-btn ${className}`
  el.dataset.action = action
  el.textContent = label
  return el
}

interface AppPill {
  readonly pill: HTMLButtonElement
  readonly title: HTMLElement
  readonly count: HTMLElement
}

function span(doc: Document, className: string): HTMLElement {
  const el = doc.createElement('span')
  el.className = className
  return el
}

function appPill(doc: Document, label: string | null): AppPill {
  const pill = button(doc, TopBarAction.Overview, '', 'wos-top-app')
  pill.title = withShortcut('Open windows', label)
  pill.setAttribute(ARIA_EXPANDED, 'false')
  pill.hidden = true
  // The face is the visible pill; the button around it is the 44 px target.
  const face = span(doc, 'wos-top-app-face')
  const title = span(doc, 'wos-top-app-title')
  const count = span(doc, 'wos-top-app-count')
  face.append(title, count)
  pill.append(face)
  return { pill, title, count }
}

function moveMenu(doc: Document, destinations: readonly DesktopDestination[]) {
  const select = doc.createElement('select')
  select.className = 'wos-top-btn wos-move-terminal'
  const prompt = doc.createElement('option')
  prompt.textContent = 'Move to…'
  select.setAttribute('aria-label', prompt.textContent)
  prompt.disabled = true
  prompt.selected = true
  select.append(prompt)
  for (const target of destinations) {
    const option = doc.createElement('option')
    option.textContent = target.name
    option.value = target.id
    select.append(option)
  }
  select.onchange = () => {
    if (!select.isConnected) return
    const target = destinations.find((item) => item.id === select.value)
    select.selectedIndex = 0
    select.blur()
    if (select.isConnected) target?.move()
  }
  return select
}

/**
 * Desktop mode's 32 px top bar: the launcher, the focused window's title (or the session status
 * until a shell is ready), and quiet controls for terminals, the console and the layout. On a
 * phone it is the status bar: the launcher, an app pill that opens the overview, and the console.
 */
export const defaultTopBar: TopBarBuilder = ({ slot: bar, bind, model, signal }) => {
  const doc = bar.ownerDocument
  const { shortcuts } = model
  const buttons = new Map<LayoutModeValue, HTMLButtonElement>()
  bar.className = 'wos-top-bar'
  bar.setAttribute('role', 'toolbar')
  bar.setAttribute('aria-label', 'Desktop')
  let chooser: HTMLSelectElement | undefined
  bar.addEventListener(
    'mousedown',
    (event) => {
      if (event.target !== chooser) event.preventDefault()
    },
    { signal },
  )
  const launcher = button(doc, TopBarAction.Launcher, 'Waffle OS', 'wos-top-launcher')
  launcher.setAttribute('aria-haspopup', 'menu')
  launcher.setAttribute(ARIA_EXPANDED, 'false')

  const title = doc.createElement('span')
  title.className = 'wos-top-title'

  const app = appPill(doc, shortcuts.toggleOverview)

  const exitFullscreen = button(
    doc,
    TopBarAction.ExitFullscreen,
    'Exit full screen',
    'wos-top-exit-fullscreen',
  )
  exitFullscreen.hidden = true
  const copy = button(doc, TopBarAction.ConfirmClipboard, 'Copy ready', 'wos-top-copy')
  copy.hidden = true

  const newTerminal = button(doc, TopBarAction.NewTerminal, '+ Term', 'wos-top-new-term')
  newTerminal.title = withShortcut('New terminal', shortcuts.newTerminal)

  const consoleButton = button(doc, TopBarAction.Console, 'Console', 'wos-top-console')
  consoleButton.title = withShortcut('Console', shortcuts.toggleConsole)
  consoleButton.setAttribute(ARIA_PRESSED, 'false')

  const layouts = doc.createElement('div')
  layouts.className = 'wos-top-layouts'
  layouts.setAttribute('role', 'group')
  layouts.setAttribute('aria-label', 'Layout')
  for (const layout of LAYOUT_CYCLE) {
    const btn = button(doc, TopBarAction.Layout, LAYOUT_LABELS[layout], 'wos-top-layout')
    btn.dataset.layout = layout
    buttons.set(layout, btn)
    layouts.append(btn)
  }

  const end = doc.createElement('div')
  end.className = 'wos-top-end'
  if (model.secondaryName) {
    bar.classList.add('wos-secondary-bar')
    const name = span(doc, 'wos-desktop-name')
    name.textContent = model.secondaryName
    end.append(exitFullscreen, newTerminal, layouts)
    bar.append(name, title, end)
  } else {
    end.append(exitFullscreen, copy, newTerminal, consoleButton, layouts)
    bar.append(launcher, title, app.pill, end)
    bind.toggleLauncher(launcher)
    bind.toggleConsole(consoleButton)
    bind.toggleOverview(app.pill)
    bind.confirmClipboard(copy)
  }
  bind.newTerminal(newTerminal)
  bind.exitFullscreen(exitFullscreen)
  for (const [layout, btn] of buttons) bind.setLayout(btn, layout)

  let previous: DesktopModel | undefined
  return {
    update(current) {
      const old = previous
      previous = current
      const { launcherOpen, panelOpen, focused, front, windowCount } = current
      if (old?.launcherOpen !== launcherOpen) toggle(launcher, ARIA_EXPANDED, launcherOpen)
      if (old?.panelOpen !== panelOpen) toggle(consoleButton, ARIA_PRESSED, panelOpen)
      if (old?.layout !== current.layout)
        for (const [mode, btn] of buttons) toggle(btn, ARIA_PRESSED, mode === current.layout)
      if (copy.hidden === current.pendingClipboard) copy.hidden = !current.pendingClipboard
      if (exitFullscreen.hidden === Boolean(focused?.fullscreen))
        exitFullscreen.hidden = !focused?.fullscreen
      if (old?.destinations !== current.destinations) {
        if (chooser) chooser.onchange = null
        chooser?.remove()
        chooser = current.destinations?.length ? moveMenu(doc, current.destinations) : undefined
        if (chooser) end.insertBefore(chooser, newTerminal)
      }
      if (old?.dragHint !== current.dragHint) title.title = current.dragHint ?? ''
      const text = current.dragHint
        ? [current.title, current.dragHint].filter(Boolean).join(' · ')
        : current.title
      if (title.textContent !== text) title.textContent = text
      const showApp = current.live && Boolean(front)
      if (app.pill.hidden === showApp) app.pill.hidden = !showApp
      if (!front) return
      if (app.title.textContent !== current.frontTitle) app.title.textContent = current.frontTitle
      const count = String(windowCount)
      if (app.count.textContent !== count) app.count.textContent = count
      if (!old?.front || old.overviewOpen !== current.overviewOpen)
        app.pill.setAttribute(ARIA_EXPANDED, String(current.overviewOpen))
      if (old?.front?.label !== front.label || old.windowCount !== windowCount)
        app.pill.setAttribute('aria-label', `${front.label}, ${count} open: show open windows`)
    },
    dispose() {
      if (chooser) chooser.onchange = null
      bar.replaceChildren()
    },
  }
}
