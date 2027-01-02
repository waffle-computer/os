import { SetTheme, themeCommand } from './preferences/theme-command'
import { createRoot, createSignal } from 'solid-js'
import { LayerKind, OVERVIEW_LAYER, WindowKind, WmShortcut, type LayerEntry } from '../wm'
import { Panel, pinned, type DesktopHost, type PanelName, type Windows } from './contracts'
import { Workspaces } from './actions'
import { Clients } from './clients'
import { onRelease, releaseFocus } from './lifetime'
import { bindDesktopKeys, Shortcut } from './keys'
import { menuItems } from './menu-items'
import { CommandGroup, type Command } from './commands/list'
import { SettingsPage } from './settings'
import type { Context } from './context-menu'
import type { Choice } from './context-actions'

const NOTICE_MS = 3200
const desktopPanels = Object.values(Panel)
type SimplePanel = Exclude<PanelName, typeof Panel.Context>
export class Desktop {
  #context?: Context
  readonly services: DesktopHost
  readonly wm: Windows
  readonly panelKeys
  readonly spaces: Workspaces
  readonly clients: Clients
  readonly doc: Document
  readonly stage: HTMLElement
  readonly signal: AbortSignal
  readonly #surface: HTMLElement
  readonly #layer: HTMLElement
  readonly #notice = createSignal('')
  #commands?: ReturnType<typeof menuItems>
  readonly #suspended = new Set<HTMLElement>()
  #owned?: LayerEntry & { id: PanelName }
  #registration?: AbortController
  #returnTo?: HTMLElement
  #timer?: number

  constructor(
    root: HTMLElement,
    stage: HTMLElement,
    layer: HTMLElement,
    wm: Windows,
    services: DesktopHost,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted()
    this.signal = signal
    this.doc = root.ownerDocument
    this.stage = stage
    this.services = services
    this.wm = wm
    this.#surface = root
    this.#layer = layer
    onRelease(signal, services.settings.bind(root, services.setTerminalAppearance))
    const spaces = new Workspaces(wm, signal, services.desktops?.id)
    this.spaces = spaces
    const keys = wm.views.keys(this.doc)
    if (!keys) throw new Error('The desktop has no keyboard router')
    this.panelKeys = bindDesktopKeys(
      this.doc.body,
      keys,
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
    this.clients = new Clients({
      wm,
      spaces,
      services,
      signal,
      root,
      bindFileItem: this.panelKeys.bindFileItem,
      lock: () => this.show(Panel.Lock),
    })
    onRelease(signal, () => this.clients.dispose())
    onRelease(signal, () => this.#retire())
    if (!spaces.primary) {
      wm.engine.frame.subscribe(() => {
        const locked = wm.isOpen(Panel.Lock)
        if (root.inert === locked) return
        root.inert = locked
        root.style.visibility = locked ? 'hidden' : ''
      }, signal)
      return
    }
    const { commands } = services
    commands.applications(
      () => pinned.filter((app) => this.clients.available(app)),
      (input, context) => this.clients.launch(input, context),
      signal,
    )
    commands.catalogue.register(SetTheme, themeCommand(services.settings), signal)
    spaces.bindLayout(services.settings)
  }

  #retire() {
    window.clearTimeout(this.#timer)
    const layer = this.#owned
    if (this.spaces.primary) this.#restore(false)
    if (!layer) return
    this.wm.engine.afterRun(() => {
      if (this.wm.engine.layers.includes(layer)) this.wm.closeLayer(layer.id)
    })
  }

  layerDismissed(id: string) {
    if (this.#owned?.id !== id) return false
    this.#restore()
    return true
  }

  appearance() {
    this.clients.openSettings(SettingsPage.Appearance)
  }
  get shortcut() {
    return this.panelKeys.label(Shortcut.Palette) ?? ''
  }
  get context() {
    return this.panel() === Panel.Context ? this.#context : undefined
  }
  get commands() {
    return this.panel() === Panel.Commands ? this.#commands : undefined
  }
  readonly message = this.#notice[0]
  activePanel() {
    return desktopPanels.find((id) => this.wm.isOpen(id))
  }
  panel() {
    // Subscribe even while closed. A replacement can reuse the same panel ID.
    const layers = this.spaces.layers()
    return this.#owned && layers.includes(this.#owned) ? this.#owned.id : undefined
  }
  overview() {
    if (this.signal.aborted || this.activePanel() === Panel.Lock) return false
    if (!this.spaces.phone()) {
      this.toggle(Panel.Workspaces)
      return true
    }
    // Release the inert stage before the picker tries to focus its front card.
    this.dismiss(false)
    return !this.signal.aborted && !this.activePanel() && this.wm.toggleOverview()
  }
  toggle(name: SimplePanel) {
    if (this.#owned?.id === name) {
      this.dismiss()
      return
    }
    this.show(name)
  }
  show(name: SimplePanel): void
  show(name: typeof Panel.Context, context: Context): void
  show(name: PanelName, context?: Context) {
    if (this.signal.aborted || this.activePanel() === Panel.Lock) return
    const original = this.#returnTo
    if (this.services.desktops) this.services.desktops.dismissPanels()
    else this.dismiss(false)
    if (this.signal.aborted || this.activePanel()) return
    const overview = this.wm.isOpen(OVERVIEW_LAYER.id)
    const overCards = overview && name === Panel.Commands
    if (overview && !overCards) this.wm.toggleOverview()
    const lock = name === Panel.Lock
    this.#context = context
    const editing =
      name === Panel.Commands &&
      this.doc.activeElement?.matches('input, textarea, [contenteditable]')
    if (context || overCards || editing) this.#returnTo = this.#focusOrigin() ?? original
    if (lock) {
      this.services.commands.automation.interrupt()
      this.wm.views.setExclusiveInput(this.#layer)
    }
    this.#layer.hidden = false
    this.#owned = {
      kind: LayerKind.Launcher,
      id: name,
      parentId: null,
      connectionGen: null,
      holdsFocus: true,
      dismissOnEscape: !lock,
      dismissOnOutside: !lock,
    }
    // All documents share layer IDs. Only the document displaying this panel owns its input.
    this.#registration = new AbortController()
    const lifetime = AbortSignal.any([this.signal, this.#registration.signal])
    this.wm.views.registerLayerElement(name, this.#layer, lifetime)
    if (name === Panel.Commands) this.#search(lifetime)
    this.wm.openLayer(this.#owned)
    this.wm.engine.frame.flush()
    if (this.signal.aborted) return
    if (!context) this.#suspend()
    this.#layer.focus({ preventScroll: true })
  }
  #focusOrigin() {
    // A button adopted by a popup can retain the opener's prototype.
    const active = this.doc.activeElement as HTMLElement | null
    if (active?.ownerDocument !== this.doc || typeof active.focus !== 'function') return
    // The outgoing menu can still be mounted under the host until Solid commits its replacement.
    if (this.#layer.contains(active) || !this.#surface.contains(active)) return
    const id = active.closest<HTMLElement>('[data-window-id]')?.dataset.windowId
    if (!id) return active
    // Guest inputs must go through the host's current focus and grant checks.
    const mount = this.wm.views.mountOf(id)
    if (!mount?.contains(active)) return active
    if (mount === active || this.wm.engine.get(id)?.kind !== WindowKind.App) return
    return active
  }

  // The page stage must remain a direct child of main. Leave the overlay and prior inert nodes alone.
  #suspend() {
    for (const node of this.#surface.children) {
      if (
        node === this.#layer ||
        !(node instanceof this.doc.defaultView!.HTMLElement) ||
        node.inert
      )
        continue
      this.#suspended.add(node)
      node.inert = true
    }
  }
  #search(lifetime: AbortSignal) {
    const { engine } = this.wm
    const id = engine.focusedId
    const target = id && engine.get(id)?.output === this.spaces.outputId ? id : null
    const { presentation } = this.spaces.current()
    this.#commands = createRoot((dispose) => {
      onRelease(lifetime, dispose)
      return menuItems(this, target)
    })
    // A resize can change the available commands while the launcher holds focus.
    engine.frame.subscribe((frame) => {
      if (frame.outputs.get(this.spaces.outputId)?.presentation === presentation) return
      engine.afterRun(() => {
        if (!lifetime.aborted) this.dismiss()
      })
    }, lifetime)
  }
  #restore(restoreFocus = true) {
    const previous = this.#returnTo
    this.#returnTo = undefined
    const ownsFocus = this.#ownsFocus()
    this.#context = undefined
    this.#commands = undefined
    releaseFocus(this.#layer)
    this.#layer.hidden = true
    for (const node of this.#suspended) node.inert = false
    this.#suspended.clear()
    const unlocking = this.#owned?.id === Panel.Lock
    if (unlocking) this.wm.views.setExclusiveInput(null)
    this.#registration?.abort()
    this.#registration = undefined
    this.#owned = undefined
    if (!restoreFocus || !ownsFocus || !this.doc.hasFocus() || !this.#ownsFocus()) return
    const id = this.wm.engine.focusedId
    const owner = previous?.closest<HTMLElement>('[data-window-id]')?.dataset.windowId
    if (previous && this.#surface.contains(previous) && (!owner || owner === id))
      previous.focus({ preventScroll: true })
    // The lock covers every desktop. Ordinary panels return focus only within their own.
    if (!unlocking && id && this.wm.engine.get(id)?.output !== this.spaces.outputId) return
    if (this.#ownsFocus()) this.services.restoreFocus()
  }
  #ownsFocus() {
    const active = this.doc.activeElement
    return active === this.doc.body || this.#layer.contains(active)
  }
  dismiss(restoreFocus = true) {
    const panel = this.#owned
    if (!panel || !this.wm.engine.layers.includes(panel)) return
    this.wm.closeLayer(panel.id)
    this.wm.engine.frame.flush()
    this.#restore(restoreFocus)
  }
  pickCommand(item: Command) {
    if (this.#owned?.id !== Panel.Commands || !this.#commands?.items().includes(item)) return
    if (item.selectPath) {
      const path = item.run()
      if (!path) this.dismiss()
      return path
    }
    this.dismiss()
    if (this.signal.aborted || this.activePanel()) return
    const usesCards =
      item.group === CommandGroup.Cards || item.command === WmShortcut.ToggleOverview
    if (!usesCards && this.wm.isOpen(OVERVIEW_LAYER.id)) this.wm.toggleOverview()
    if (!this.signal.aborted && !this.activePanel()) item.run()
  }
  hasContext(context: Context) {
    return !this.signal.aborted && this.#context === context && this.wm.isOpen(Panel.Context)
  }
  pickContext(context: Context, choice: Choice) {
    if (!this.hasContext(context)) return
    this.dismiss(false)
    if (this.signal.aborted || this.activePanel()) return
    if (!context.target || context.target.current()) choice.run()
    if (!this.activePanel() && this.#ownsFocus()) this.services.restoreFocus()
  }
  notice(text: string) {
    if (this.signal.aborted) return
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
