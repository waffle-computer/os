import { createSignal, type Accessor } from 'solid-js'
import { render } from '@solidjs/web'
import { LayoutConst, WindowKind, WindowStateKey, WmCommandKind as Op } from '../wm'
import { App, type AppName, type DesktopServices, type Windows } from './contracts'
import { FilesApp } from './files'
import { SettingsApp, SettingsPage, type SettingsPageValue } from './settings'
import { shortcuts } from './keys'
import type { Preferences } from './preferences'
import type { Workspaces } from './actions'

interface ClientMount {
  readonly root: HTMLElement
  readonly dispose: () => void
}

interface Options {
  readonly wm: Windows
  readonly spaces: Workspaces
  readonly services: DesktopServices
  readonly prefs: Accessor<Preferences>
  readonly commands: () => void
  readonly lock: () => void
  readonly root: HTMLElement
}

const terminalField = '[data-terminal-input]'
export class Clients {
  readonly #mounts = new Map<string, ClientMount>()
  readonly #options: Options
  readonly #page = createSignal<SettingsPageValue>(SettingsPage.Appearance, { equals: false })
  #serial = 0

  constructor(options: Options) {
    this.#options = options
  }

  openSettings(page: SettingsPageValue) {
    this.#page[1](page)
    this.open(App.Settings)
  }

  task(app: AppName, newWindow = false) {
    const { wm, spaces } = this.#options
    const { windows, focusedId } = wm.engine.frame.get()
    const local = Array.from(windows.values()).filter(
      (w) => w.workspaceId === spaces.current().activeWorkspaceId && w.appId === app,
    )
    const chosen = local[0]
    if (!chosen || newWindow) {
      this.open(app, newWindow)
      return
    }
    if (chosen.id === focusedId && local.length === 1 && !spaces.phone()) {
      spaces.run({ kind: Op.ToggleState, id: chosen.id, state: WindowStateKey.Minimized })
      return
    }
    const index = local.findIndex((w) => w.id === focusedId)
    spaces.focus(local[(index + 1) % local.length]!.id)
  }
  open(app: AppName, additional = false) {
    const { wm, spaces } = this.#options
    const mounted = wm.engine.frame.get().windows
    const existing = Array.from(mounted.values()).find(
      (w) =>
        w.appId === app &&
        (app !== App.Terminal || w.workspaceId === spaces.current().activeWorkspaceId),
    )
    if (existing && !additional) {
      spaces.focus(existing.id)
      return
    }
    this.#mount(app)
  }
  #mount(app: AppName) {
    const { spaces, wm, root: host } = this.#options
    const doc = host.ownerDocument
    const id = 'client-' + ++this.#serial
    const root = doc.createElement('div')
    root.className = 'desktop-client'
    root.tabIndex = -1
    root.setAttribute('aria-label', app)
    const dispose = render(() => this.#content(app, id), root)
    this.#mounts.set(id, { root, dispose })
    wm.views.registerMount(id, root)
    const windowKind = app === App.Terminal ? WindowKind.Terminal : WindowKind.App
    const size = doc.defaultView!.getComputedStyle(host)
    const dimension = (axis: string) =>
      Number.parseFloat(size.getPropertyValue('--' + app.toLowerCase() + '-' + axis))
    const { viewport } = spaces.current()
    const margin = 2 * LayoutConst.DesktopPaddingPx
    const titleHeight = Number.parseFloat(size.getPropertyValue('--title-h'))
    const committed = {
      width: Math.min(dimension('width'), Math.max(1, viewport.width - margin)),
      height: Math.min(dimension('height'), Math.max(1, viewport.height - margin - titleHeight)),
    }
    const title = app === App.Terminal ? 'Terminal · ~/Projects/waffle-os' : app
    spaces.run({ kind: Op.AddWindow, id, appId: app, windowKind, title, committed })
    this.focus(id)
  }
  #content(app: AppName, id: string) {
    const { services, wm, lock, spaces, prefs, commands } = this.#options
    if (app === App.Files) return <FilesApp model={services.files} />
    if (app === App.Settings)
      return (
        <SettingsApp
          model={services.settings}
          page={this.#page[0]()}
          lock={lock}
          shortcuts={shortcuts(wm.keys)}
          phone={spaces.phone()}
          layout={(mode) => wm.setLayout(mode)}
        />
      )
    const View = app === App.Terminal ? services.Terminal : services.Editor
    return (
      <View
        preferences={prefs()}
        layout={spaces.output().layout}
        phone={spaces.phone()}
        open={(name) => this.open(name)}
        commands={commands}
        lock={lock}
        close={() => this.close(id)}
      />
    )
  }
  focus(id: string | null) {
    const { root: host, wm } = this.#options
    if (!id) return
    const root = this.#mounts.get(id)?.root
    if (!root || root.contains(host.ownerDocument.activeElement) || wm.engine.focusedId !== id)
      return
    const input = root.querySelector<HTMLElement>(terminalField)
    if (input && this.#options.spaces.phone()) return
    ;(input ?? root).focus({ preventScroll: true })
  }
  close(id: string) {
    const { wm } = this.#options
    wm.engine.afterRun(() => {
      const client = this.#mounts.get(id)
      if (!client) return
      this.#mounts.delete(id)
      wm.removeWindow(id, client.root)
      client.dispose()
    })
  }
  dispose() {
    for (const id of this.#mounts.keys()) this.close(id)
  }
}
