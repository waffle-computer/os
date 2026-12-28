import { createSignal, Errored } from 'solid-js'
import { render, type JSX } from '@solidjs/web'
import { LayoutConst, WindowKind, WmCommandKind as Op } from '../wm'
import {
  App,
  matchesApp,
  TITLE_HEIGHT,
  type AppName,
  type DesktopHost,
  type Windows,
} from './contracts'
import { FilesApp, focusFiles, type BindFileItem } from './files'
import { SettingsApp, SettingsPage, type SettingsPageValue } from './settings'
import { shortcuts } from './keys'
import { releaseFocus } from './lifetime'
import type { Workspaces } from './actions'
import { ClientFailure } from './client-failure'

interface ClientMount {
  readonly root: HTMLElement
  readonly dispose: () => void
  readonly focus: (root: HTMLElement) => void
}

interface Options {
  readonly bindFileItem: BindFileItem
  readonly wm: Windows
  readonly spaces: Workspaces
  readonly services: DesktopHost
  readonly signal: AbortSignal
  readonly lock: () => void
  readonly root: HTMLElement
}

// A retiring presentation can still have a close queued when its replacement mounts.
let nextClient = 0

function focusRoot(root: HTMLElement) {
  root.focus({ preventScroll: true })
}

function initialSize({ root, spaces }: Options, app: AppName) {
  const size = root.ownerDocument.defaultView!.getComputedStyle(root)
  const dimension = (axis: string) =>
    Number.parseFloat(size.getPropertyValue('--' + app.toLowerCase() + '-' + axis))
  const { viewport } = spaces.current()
  const margin = 2 * LayoutConst.DesktopPaddingPx
  return {
    width: Math.min(dimension('width'), Math.max(1, viewport.width - margin)),
    height: Math.min(dimension('height'), Math.max(1, viewport.height - margin - TITLE_HEIGHT)),
  }
}

/** Own only local app roots. Guest mounts belong to the page through every view change. */
export class Clients {
  readonly #mounts = new Map<string, ClientMount>()
  readonly #options: Options
  readonly #page = createSignal<SettingsPageValue>(SettingsPage.Appearance, { equals: false })

  constructor(options: Options) {
    this.#options = options
  }

  available(app: AppName) {
    const { services, spaces } = this.#options
    if (!spaces.primary && app !== App.Terminal) return false
    if (app === App.Files) return Boolean(services.files())
    if (app === App.Editor) return Boolean(services.openEditor)
    if (app !== App.Terminal || services.canOpenTerminal()) return true
    // A follower can still switch to a shared terminal.
    const { windows } = spaces.frame()
    return spaces.output().liveWindowIds.some((id) => {
      const window = windows.get(id)
      return window && matchesApp(window, app)
    })
  }

  openSettings(page: SettingsPageValue) {
    this.#page[1](page)
    this.open(App.Settings)
  }

  open(app: AppName, additional = false) {
    const { wm, spaces, services, signal } = this.#options
    if (signal.aborted || (!spaces.primary && app !== App.Terminal)) return
    const mounted = wm.engine.frame.get().windows
    const output = spaces.current()
    const newTerminal = app === App.Terminal && services.canOpenTerminal()
    const existing = output.liveWindowIds.find((id) => {
      const window = mounted.get(id)!
      return (
        matchesApp(window, app) && (!newTerminal || window.workspaceId === output.activeWorkspaceId)
      )
    })
    if (existing && !(additional && newTerminal)) return spaces.focus(existing)
    if (newTerminal) return services.newTerminal()
    if (app === App.Editor) return services.openEditor?.()
    if (app === App.Settings) return this.#settings()
    if (app !== App.Files) return
    const model = services.files()
    if (!model) return
    // The guest may have written since boot, even when this disk has no live watch.
    model.reload()
    this.mount(
      app,
      (id) => (
        <FilesApp
          model={model}
          bindItem={this.#options.bindFileItem}
          canFocusPreview={() => this.#canFocus(id)}
        />
      ),
      focusFiles,
    )
  }

  #canFocus(id: string) {
    const { wm, signal } = this.#options
    const root = this.#mounts.get(id)?.root
    return (
      !signal.aborted &&
      root !== undefined &&
      wm.views.mountOf(id) === root &&
      wm.engine.focusedId === id &&
      !wm.engine.layers.some((layer) => layer.holdsFocus)
    )
  }

  #settings() {
    const { services, wm, lock, spaces } = this.#options
    this.mount(App.Settings, () => (
      <SettingsApp
        model={services.settings}
        prefs={services.prefs}
        cards={services.cards}
        page={this.#page[0]()}
        lock={lock}
        shortcuts={shortcuts(wm.keys, services.canOpenTerminal())}
        phone={spaces.phone()}
        layout={(mode) => wm.setLayout(mode)}
      />
    ))
  }

  mount(
    app: AppName,
    content: (id: string) => JSX.Element,
    focus: ClientMount['focus'] = focusRoot,
  ) {
    const { spaces, wm, root: host, signal } = this.#options
    if (signal.aborted) return
    const id = 'client-' + ++nextClient
    const root = host.ownerDocument.createElement('div')
    root.className = 'desktop-client'
    root.tabIndex = -1
    root.setAttribute('aria-label', app)
    const committed = initialSize(this.#options, app)
    const dispose = render(
      () => (
        <Errored
          fallback={(_, reset) => (
            <ClientFailure
              app={app}
              root={root}
              reset={reset}
              canFocus={() => this.#canFocus(id)}
              restoreFocus={() => focus(root)}
            />
          )}
        >
          {content(id)}
        </Errored>
      ),
      root,
      undefined,
      { onError: (error) => console.error(`Could not render ${app}.`, error) },
    )
    if (signal.aborted) return dispose()
    this.#mounts.set(id, { root, dispose, focus })
    try {
      wm.views.registerMount(id, root)
      const windowKind = app === App.Terminal ? WindowKind.Terminal : WindowKind.App
      spaces.run({ kind: Op.AddWindow, id, appId: app, windowKind, title: app, committed })
    } catch (error) {
      this.closeRequested(id)
      throw error
    }
  }

  focus(id: string | null) {
    const { root: host, wm, signal } = this.#options
    if (!id || signal.aborted || wm.engine.focusedId !== id) return
    const client = this.#mounts.get(id)
    if (!client || client.root.contains(host.ownerDocument.activeElement)) return
    client.focus(client.root)
  }

  closeRequested(id: string) {
    const { wm, signal } = this.#options
    const client = this.#mounts.get(id)
    if (!client) return
    this.#mounts.delete(id)
    wm.engine.afterRun(() => {
      try {
        if (!signal.aborted && wm.views.mountOf(id) === client.root) releaseFocus(client.root)
        wm.removeWindow(id, client.root)
      } finally {
        client.dispose()
      }
    })
  }

  dispose() {
    for (const id of this.#mounts.keys()) this.closeRequested(id)
  }
}
