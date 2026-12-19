import { LAYOUT_CYCLE, LayoutMode, withShortcut, type LayoutModeValue } from '../../wm'
import type { TopBarBuilder } from './parts'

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

  return {
    update(current) {
      const { launcherOpen, panelOpen, focused, front, windowCount } = current
      launcher.setAttribute(ARIA_EXPANDED, String(launcherOpen))
      launcher.classList.toggle(ACTIVE_CLASS, launcherOpen)
      consoleButton.setAttribute(ARIA_PRESSED, String(panelOpen))
      consoleButton.classList.toggle(ACTIVE_CLASS, panelOpen)
      for (const [mode, btn] of buttons) {
        const active = mode === current.layout
        btn.classList.toggle(ACTIVE_CLASS, active)
        btn.setAttribute(ARIA_PRESSED, String(active))
      }
      copy.hidden = !current.pendingClipboard
      exitFullscreen.hidden = !focused?.fullscreen
      if (title.textContent !== current.title) title.textContent = current.title
      app.pill.hidden = !current.live || !front
      if (!front) return
      if (app.title.textContent !== current.frontTitle) app.title.textContent = current.frontTitle
      const count = String(windowCount)
      if (app.count.textContent !== count) app.count.textContent = count
      app.pill.setAttribute(ARIA_EXPANDED, String(current.overviewOpen))
      app.pill.setAttribute('aria-label', `${front.label}, ${count} open: show open windows`)
    },
    dispose() {
      bar.replaceChildren()
    },
  }
}
