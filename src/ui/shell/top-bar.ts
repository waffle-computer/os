import { LAYOUT_CYCLE, LayoutMode, withShortcut, type LayoutModeValue } from '../../wm'
import type { DesktopModel, TopBarBuilder } from './parts'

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
  // This bar has no editable fields. Its title and gaps also leave typing with the client.
  bar.addEventListener('mousedown', (event) => event.preventDefault(), { signal })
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
  end.append(exitFullscreen, copy, newTerminal, consoleButton, layouts)
  bar.append(launcher, title, app.pill, end)

  bind.toggleLauncher(launcher)
  bind.newTerminal(newTerminal)
  bind.toggleConsole(consoleButton)
  bind.toggleOverview(app.pill)
  bind.exitFullscreen(exitFullscreen)
  bind.confirmClipboard(copy)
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
      if (title.textContent !== current.title) title.textContent = current.title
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
      bar.replaceChildren()
    },
  }
}
