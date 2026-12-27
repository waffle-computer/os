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

const NOTICE_MS = 3200
const desktopPanels = Object.values(Panel)
export class Desktop {
  readonly services: DesktopServices
  readonly wm: Windows
  readonly spaces: Workspaces
  readonly clients: Clients
  readonly doc: Document
  readonly prefs: Accessor<Preferences>
  readonly signal: AbortSignal
  readonly #surface: HTMLElement
  readonly #layer: HTMLElement
  readonly #notice = createSignal('')
  readonly #items = createSignal<readonly Command[]>([])
  readonly #peek = createSignal(false)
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
      this.#peek[1](false)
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
  readonly commands = this.#items[0]
  readonly message = this.#notice[0]
  readonly peeking = this.#peek[0]
  readonly togglePeek = () => this.#peek[1]((value) => !value)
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
  toggle(name: PanelName) {
    if (this.activePanel() === name) {
      this.dismiss()
      return
    }
    this.show(name)
  }
  show(name: PanelName) {
    if (this.activePanel() === Panel.Lock) return
    this.dismiss()
    if (this.wm.isOpen(OVERVIEW_LAYER.id)) this.wm.toggleOverview()
    if (name === Panel.Commands) this.#search()
    const lock = name === Panel.Lock
    if (lock) this.wm.views.setExclusiveInput(this.#layer)
    this.#surface.inert = true
    this.#layer.hidden = false
    this.wm.openLayer({
      kind: LayerKind.Launcher,
      id: name,
      parentId: null,
      connectionGen: null,
      holdsFocus: true,
      dismissOnEscape: !lock,
      dismissOnOutside: false,
    })
    this.wm.engine.frame.flush()
    this.#layer.focus({ preventScroll: true })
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
  #restore() {
    this.#request++
    this.#layer.hidden = true
    this.#surface.inert = false
    this.wm.views.setExclusiveInput(null)
    this.clients.focus(this.wm.engine.focusedId)
  }
  dismiss() {
    const panel = this.activePanel()
    if (!panel) return
    this.wm.closeLayer(panel)
    this.wm.engine.frame.flush()
    this.#restore()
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
