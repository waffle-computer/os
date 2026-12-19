import {
  LAYOUT_CYCLE,
  LayerKind,
  LayoutMode,
  MAIN_OUTPUT,
  WindowKind,
  withShortcut,
  WmShortcut,
  type HostedKeys,
  type LayoutModeValue,
  type WindowView,
  type WmFrame,
} from '../../wm'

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

export interface TopBarActions {
  toggleLauncher(): void
  newTerminal(): void
  toggleConsole(): void
  setLayout(layout: LayoutModeValue): void
  confirmClipboard(): void
  exitFullscreen(id: string): void
  toggleOverview(): void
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
export class TopBar {
  readonly element: HTMLElement
  /** Pressing these never counts as outside their layer. */
  readonly launcherButton: HTMLButtonElement
  readonly consoleButton: HTMLButtonElement
  readonly #title: HTMLElement
  readonly #newTerminal: HTMLButtonElement
  readonly #copy: HTMLButtonElement
  readonly #exitFullscreen: HTMLButtonElement
  readonly #app: AppPill
  readonly #layouts = new Map<LayoutModeValue, HTMLButtonElement>()
  #status = ''
  #live = false
  #fullscreenId: string | null = null
  #frame: WmFrame | null = null

  /** Tooltips show each control's shortcut from `keys`, in this platform's style. */
  constructor(
    doc: Document,
    actions: TopBarActions,
    keys: Pick<HostedKeys, 'label'>,
    signal: AbortSignal,
  ) {
    const bar = doc.createElement('header')
    bar.className = 'wos-top-bar'
    bar.setAttribute('role', 'toolbar')
    bar.setAttribute('aria-label', 'Desktop')
    // A press acts on the focused window without taking its keyboard focus, as a menu bar does.
    bar.addEventListener('mousedown', (event) => event.preventDefault(), { signal })

    const launcher = button(doc, TopBarAction.Launcher, 'Waffle OS', 'wos-top-launcher')
    launcher.setAttribute('aria-haspopup', 'menu')
    launcher.setAttribute(ARIA_EXPANDED, 'false')
    launcher.addEventListener('click', () => actions.toggleLauncher(), { signal })

    const title = doc.createElement('span')
    title.className = 'wos-top-title'

    const app = appPill(doc, keys.label(WmShortcut.ToggleOverview))
    app.pill.addEventListener('click', () => actions.toggleOverview(), { signal })

    const exitFullscreen = button(
      doc,
      TopBarAction.ExitFullscreen,
      'Exit full screen',
      'wos-top-exit-fullscreen',
    )
    exitFullscreen.hidden = true
    exitFullscreen.addEventListener(
      'click',
      () => {
        if (this.#fullscreenId !== null) actions.exitFullscreen(this.#fullscreenId)
      },
      { signal },
    )

    const copy = button(doc, TopBarAction.ConfirmClipboard, 'Copy ready', 'wos-top-copy')
    copy.hidden = true
    copy.addEventListener('click', () => actions.confirmClipboard(), { signal })

    const newTerminal = button(doc, TopBarAction.NewTerminal, '+ Term', 'wos-top-new-term')
    newTerminal.title = withShortcut('New terminal', keys.label(WmShortcut.NewTerminal))
    newTerminal.disabled = true
    newTerminal.addEventListener('click', () => actions.newTerminal(), { signal })

    const consoleButton = button(doc, TopBarAction.Console, 'Console', 'wos-top-console')
    consoleButton.title = withShortcut('Console', keys.label(WmShortcut.ToggleConsole))
    consoleButton.setAttribute(ARIA_PRESSED, 'false')
    consoleButton.addEventListener('click', () => actions.toggleConsole(), { signal })

    const layouts = doc.createElement('div')
    layouts.className = 'wos-top-layouts'
    layouts.setAttribute('role', 'group')
    layouts.setAttribute('aria-label', 'Layout')
    for (const layout of LAYOUT_CYCLE) {
      const btn = button(doc, TopBarAction.Layout, LAYOUT_LABELS[layout], 'wos-top-layout')
      btn.dataset.layout = layout
      btn.addEventListener('click', () => actions.setLayout(layout), { signal })
      this.#layouts.set(layout, btn)
      layouts.append(btn)
    }

    const end = doc.createElement('div')
    end.className = 'wos-top-end'
    end.append(exitFullscreen, copy, newTerminal, consoleButton, layouts)
    bar.append(launcher, title, app.pill, end)

    signal.addEventListener('abort', () => bar.remove(), { once: true })
    this.element = bar
    this.launcherButton = launcher
    this.consoleButton = consoleButton
    this.#title = title
    this.#newTerminal = newTerminal
    this.#copy = copy
    this.#exitFullscreen = exitFullscreen
    this.#app = app
  }

  /** A boot is live: windows can open. */
  setLive(live: boolean): void {
    this.#live = live
    this.#newTerminal.disabled = !live
    if (this.#frame) this.#renderApp(this.#frame)
  }

  /** Shown in place of a terminal's name, or of none; with `''`, names show again. */
  setStatus(text: string): void {
    this.#status = text
    this.#renderTitle()
    if (this.#frame) this.#renderApp(this.#frame)
  }

  setPendingClipboard(pending: boolean): void {
    this.#copy.hidden = !pending
  }

  setLauncherOpen(open: boolean): void {
    this.launcherButton.setAttribute(ARIA_EXPANDED, String(open))
    this.launcherButton.classList.toggle(ACTIVE_CLASS, open)
  }

  render(frame: WmFrame): void {
    this.#frame = frame
    const consoleOpen = frame.layers.some((layer) => layer.kind === LayerKind.ConsolePanel)
    this.consoleButton.setAttribute(ARIA_PRESSED, String(consoleOpen))
    this.consoleButton.classList.toggle(ACTIVE_CLASS, consoleOpen)
    const layout = frame.outputs.get(MAIN_OUTPUT)?.layout
    for (const [mode, btn] of this.#layouts) {
      const active = mode === layout
      btn.classList.toggle(ACTIVE_CLASS, active)
      btn.setAttribute(ARIA_PRESSED, String(active))
    }
    const focused = frame.focusedId === null ? undefined : frame.windows.get(frame.focusedId)
    this.#fullscreenId = focused?.fullscreen ? focused.id : null
    this.#exitFullscreen.hidden = this.#fullscreenId === null
    this.#renderTitle()
    this.#renderApp(frame)
  }

  /** The pill names the front app (focused, or behind the overview) and counts the open ones. */
  #renderApp(frame: WmFrame): void {
    const output = frame.outputs.get(MAIN_OUTPUT)
    const front = output?.recentIds[0]
    const view = front === undefined ? undefined : frame.windows.get(front)
    const count = output?.windowIds.length ?? 0
    const { pill, title, count: badge } = this.#app
    pill.hidden = !this.#live || view === undefined
    if (view === undefined) return
    const text = this.#nameOrStatus(view)
    if (title.textContent !== text) title.textContent = text
    const countText = String(count)
    if (badge.textContent !== countText) badge.textContent = countText
    const overview = frame.layers.some((layer) => layer.kind === LayerKind.Overview)
    pill.setAttribute(ARIA_EXPANDED, String(overview))
    pill.setAttribute('aria-label', `${view.label}, ${count} open: show open windows`)
  }

  /** The status is about the terminals, so an app in front keeps its name. */
  #nameOrStatus(view: WindowView | undefined): string {
    if (view?.kind === WindowKind.Wayland) return view.label
    return this.#status || (view?.label ?? '')
  }

  #renderTitle(): void {
    const frame = this.#frame
    const focused = frame?.focusedId ? frame.windows.get(frame.focusedId) : undefined
    const text = this.#nameOrStatus(focused)
    if (this.#title.textContent !== text) this.#title.textContent = text
  }
}
