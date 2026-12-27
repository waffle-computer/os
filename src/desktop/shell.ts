import { createSignal, type Accessor } from 'solid-js'
import { LayerKind, OVERVIEW_LAYER, type WmParts } from '../wm'
import { App, Panel, type DesktopServices, type PanelName, type Windows } from './contracts'
import { Workspaces } from './actions'
import { Clients } from './clients'
import { desktopParts } from './decoration'
import { bindDesktopKeys, Shortcut } from './keys'
import { fileItems, menuItems } from './menu-items'
import type { Preferences } from './preferences'
import type { Command } from './commands/list'
import { SettingsPage } from './settings'
import type { Context } from './context-menu'
import type { Choice } from './context-actions'

const NOTICE_MS = 3200
const desktopPanels = Object.values(Panel)
type SimplePanel = Exclude<PanelName, typeof Panel.Context>
export class Desktop {
  #context?: Context
  readonly services: DesktopServices
  readonly wm: Windows
  readonly spaces: Workspaces
  readonly clients: Clients
  readonly doc: Document
  readonly stage: HTMLElement
  readonly prefs: Accessor<Preferences>
  readonly signal: AbortSignal
  readonly #surface: HTMLElement
  readonly #layer: HTMLElement
  readonly #notice = createSignal('')
  readonly #items = createSignal<readonly Command[]>([])
  #returnTo?: HTMLElement
  #timer?: number
  #request = 0

  constructor(
    surface: HTMLElement,
    stage: HTMLElement,
    layer: HTMLElement,
    services: DesktopServices,
    signal: AbortSignal,
  ) {
    this.signal = signal
    this.doc = surface.ownerDocument
    this.stage = stage
    this.services = services
    this.#surface = surface
    this.#layer = layer
    const root = surface.parentElement!
    const [prefs, setPrefs] = createSignal(services.settings.snapshot())
    this.prefs = prefs
    const unbind = services.settings.bind(root, services.setTerminalAppearance)
    const release = services.settings.follow(setPrefs)
    const titleHeight = Number.parseInt(getComputedStyle(root).getPropertyValue('--title-h'), 10)
    const wm = services.attach(
      stage,
      {
        focus: (id, explicit) => {
          if (this.#context && !explicit) return
          const active = this.doc.activeElement
          if (explicit || active === this.doc.body || surface.contains(active))
            this.clients?.focus(id)
        },
        close: (id) => this.clients.close(id),
        overview: () => this.overview(),
        newTerminal: () => this.clients.open(App.Terminal, true),
        dismissed: (id) => {
          if (desktopPanels.some((p) => p === id)) this.#restore()
        },
      },
      signal,
      titleHeight,
    )
    this.wm = wm
    const spaces = new Workspaces(wm, signal)
    this.spaces = spaces
    this.clients = new Clients({
      wm,
      spaces,
      services,
      prefs,
      root,
      commands: () => this.show(Panel.Commands),
      lock: () => this.show(Panel.Lock),
    })
    const parts: WmParts = desktopParts(wm, root, () => services.settings.snapshot().motion)
    wm.present(parts, signal)
    wm.views.registerLayerElement(Panel.Context, layer, signal)
    bindDesktopKeys(
      this.doc.body,
      wm.keys,
      wm.views.keymap.platform,
      {
        commands: () => this.toggle(Panel.Commands),
        step: (delta) => {
          if (!this.activePanel()) spaces.step(delta)
        },
        workspaces: () => this.toggle(Panel.Workspaces),
      },
      signal,
    )
    spaces.initialize(services.settings.snapshot().layout)
    wm.engine.frame.subscribe((frame) => {
      const layout = frame.outputs.get(spaces.current().id)!.layout
      services.settings.observeLayout(layout)
    }, signal)
    signal.addEventListener(
      'abort',
      () => {
        this.#request++
        window.clearTimeout(this.#timer)
        wm.views.setExclusiveInput(null)
        this.clients.dispose()
        unbind()
        release()
      },
      { once: true },
    )
  }

  appearance() {
    this.clients.openSettings(SettingsPage.Appearance)
  }
  get shortcut() {
    return this.wm.keys.label(Shortcut.Palette) ?? ''
  }
  get context() {
    // Track the whole frame even when two consecutive layers have the same panel id.
    return this.panel() === Panel.Context ? this.#context : undefined
  }
  readonly commands = this.#items[0]
  readonly message = this.#notice[0]
  activePanel() {
    return desktopPanels.find((id) => this.wm.isOpen(id))
  }
  panel() {
    return desktopPanels.find((id) => this.spaces.frame().layers.some((layer) => layer.id === id))
  }
  overview() {
    if (this.spaces.phone()) return this.wm.toggleOverview()
    this.toggle(Panel.Workspaces)
    return true
  }
  toggle(name: SimplePanel) {
    if (this.activePanel() === name) {
      this.dismiss()
      return
    }
    this.show(name)
  }
  show(name: SimplePanel): void
  show(name: typeof Panel.Context, context: Context): void
  show(name: PanelName, context?: Context) {
    if (this.activePanel() === Panel.Lock) return
    const original = this.#returnTo
    this.dismiss(false)
    if (this.wm.isOpen(OVERVIEW_LAYER.id)) this.wm.toggleOverview()
    if (name === Panel.Commands) this.#search()
    const lock = name === Panel.Lock
    this.#context = context
    if (context) this.#returnTo = this.#focusOrigin() ?? original
    if (lock) this.wm.views.setExclusiveInput(this.#layer)
    this.#surface.inert = !context
    this.#layer.hidden = false
    this.wm.openLayer({
      kind: LayerKind.Launcher,
      id: name,
      parentId: null,
      connectionGen: null,
      holdsFocus: true,
      dismissOnEscape: !lock,
      dismissOnOutside: Boolean(context),
    })
    this.wm.engine.frame.flush()
    this.#layer.focus({ preventScroll: true })
  }
  #focusOrigin() {
    const active = this.doc.activeElement
    if (!(active instanceof this.doc.defaultView!.HTMLElement) || !this.#surface.contains(active))
      return
    const id = this.wm.engine.focusedId
    if (id && this.wm.views.mountOf(id) === active) return
    return active
  }
  #search() {
    const target = this.wm.engine.focusedId
    const request = ++this.#request
    const commands = menuItems(this, target)
    this.#items[1](commands)
    void fileItems(this)
      .then((files) => {
        if (this.#request === request) this.#items[1](commands.concat(files))
      })
      .catch(() => {
        if (request === this.#request) this.notice('Files are unavailable')
      })
  }
  #restore(restoreFocus = true) {
    const previous = this.#returnTo
    this.#returnTo = undefined
    const ownsFocus = this.#ownsFocus()
    this.#context = undefined
    this.#request++
    this.#layer.hidden = true
    this.#surface.inert = false
    this.wm.views.setExclusiveInput(null)
    if (!restoreFocus || !ownsFocus || !this.doc.hasFocus()) return
    const id = this.wm.engine.focusedId
    const owner = previous?.closest<HTMLElement>('[data-window-id]')?.dataset.windowId
    if (previous && this.#surface.contains(previous) && (!owner || owner === id))
      previous.focus({ preventScroll: true })
    if (this.#ownsFocus()) this.clients.focus(id)
  }
  #ownsFocus() {
    const active = this.doc.activeElement
    return active === this.doc.body || this.#layer.contains(active)
  }
  dismiss(restoreFocus = true) {
    const panel = this.activePanel()
    if (!panel) return
    this.wm.closeLayer(panel)
    this.wm.engine.frame.flush()
    this.#restore(restoreFocus)
  }
  hasContext(context: Context) {
    return !this.signal.aborted && this.#context === context && this.wm.isOpen(Panel.Context)
  }
  pickContext(context: Context, choice: Choice) {
    if (!this.hasContext(context)) return
    this.dismiss(false)
    if (this.signal.aborted || this.activePanel()) return
    choice.run()
    if (!this.activePanel() && this.#ownsFocus()) this.clients.focus(this.wm.engine.focusedId)
  }
  notice(text: string) {
    window.clearTimeout(this.#timer)
    this.#notice[1](text)
    this.#timer = window.setTimeout(() => this.#notice[1](''), NOTICE_MS)
  }
  perform(promise: Promise<unknown>) {
    void promise.catch((e: unknown) => {
      if (!this.signal.aborted) this.notice(e instanceof Error ? e.message : 'Action failed')
    })
  }
}
