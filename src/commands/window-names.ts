import type { ShellWm } from '../ui/shell/wm'
import { WindowKind, type OutputView, type WindowView, type WmFrame } from '../wm'
import {
  Application,
  Source,
  type Caller,
  type Listing,
  type OutputInfo,
  type WindowInfo,
} from './contract'

type Windows = Pick<ShellWm, 'engine' | 'views'>
interface OutputNames {
  readonly id: string
  readonly order: OutputView['workspaces']
  readonly desktops: ReadonlyMap<string, string>
}

const WINDOW_ID = /^w[0-9]+$/i
const HOST_APPS = new Set(Object.values(Application).map((app) => app.toLowerCase()))
const NO_WINDOW = 'Window not found. Run waffle list to see open windows.'

function application(view: WindowView) {
  if (view.kind === WindowKind.Terminal) return Application.Terminal
  const app = view.appId.trim()
  if (view.kind === WindowKind.App) return app
  if (!app) return 'Wayland'
  // Guest-controlled app IDs must not impersonate a built-in or a retired window.
  return HOST_APPS.has(app.toLowerCase()) || WINDOW_ID.test(app) ? 'Wayland ' + app : app
}

/** Mounts can change documents without ending the lifetime of their window. */
export class WindowNames {
  readonly #windows = new Map<string, string>()
  readonly #outputs = new Map<string, OutputNames>()
  #window = 0
  #output = 0
  #desktop = 0

  constructor(
    private readonly wm: Windows,
    private readonly signal: AbortSignal,
  ) {
    const { engine, views } = wm
    const mounted = (id: string) => {
      if (!engine.get(id)) this.#windows.delete(id)
      if (views.mountKey(id) && !this.#windows.has(id)) this.#windows.set(id, 'w' + ++this.#window)
    }
    for (const id of engine.windowIds) mounted(id)
    views.onMountChange(mounted, signal)
    engine.frame.subscribe((frame) => {
      if (this.#outputs.size) this.#sync(frame)
    }, signal)
  }

  #sync(frame: WmFrame) {
    for (const id of this.#outputs.keys()) if (!frame.outputs.has(id)) this.#outputs.delete(id)
    for (const [key, output] of frame.outputs) {
      const last = this.#outputs.get(key)
      if (last?.order === output.workspaces) continue
      const desktops = new Map<string, string>()
      for (const { id } of output.workspaces)
        desktops.set(id, last?.desktops.get(id) ?? 'd' + ++this.#desktop)
      this.#outputs.set(key, {
        id: last?.id ?? 'o' + ++this.#output,
        order: output.workspaces,
        desktops,
      })
    }
  }

  readonly windowId = (id: string): string | undefined => {
    if (this.signal.aborted || !this.wm.engine.get(id) || !this.wm.views.mountKey(id)) return
    return this.#windows.get(id)
  }

  #info(view: WindowView): WindowInfo {
    const output = this.#outputs.get(view.output)!
    return {
      id: this.#windows.get(view.id)!,
      title: view.label,
      app: application(view),
      desktop: output.desktops.get(view.workspaceId)!,
      output: output.id,
      focused: view.focused,
      hidden: !view.visible,
      rect: view.rect,
    }
  }

  list(apps: readonly string[]): Listing {
    const frame = this.wm.engine.frame.get()
    this.#sync(frame)
    const outputs: OutputInfo[] = []
    const desktops: Listing['desktops'][number][] = []
    const windows: WindowInfo[] = []
    for (const [key, output] of frame.outputs) {
      const names = this.#outputs.get(key)!
      outputs.push({ id: names.id, layout: output.layout })
      for (const [workspace, id] of names.desktops)
        desktops.push({ id, output: names.id, active: workspace === output.activeWorkspaceId })
    }
    for (const view of frame.windows.values()) {
      if (this.windowId(view.id)) windows.push(this.#info(view))
    }
    return { windows, desktops, outputs, apps }
  }

  #lookup(name: string, frame: WmFrame): WindowView | string {
    const key = name.toLowerCase()
    const matches: WindowView[] = []
    const byId = WINDOW_ID.test(key)
    for (const view of frame.windows.values()) {
      if (!this.windowId(view.id)) continue
      const value = byId ? this.#windows.get(view.id) : application(view).toLowerCase()
      if (key && value === key) matches.push(view)
    }
    if (matches.length < 2) return matches[0] ?? NO_WINDOW
    this.#sync(frame)
    const choices = matches.map((view) => {
      const { id, title, desktop } = this.#info(view)
      return `${id} ${title} (${desktop})`
    })
    return 'More than one window matches. Choose a window ID. ' + choices.join(', ')
  }

  resolve(caller: Caller, target?: string): WindowView | string {
    const frame = this.wm.engine.frame.get()
    if (target === undefined) {
      const term = caller.terminal && frame.windows.get(caller.terminal)
      if (!term || term.kind !== WindowKind.Terminal)
        return 'Specify a window ID or app name. Run waffle list to see open windows.'
      return term
    }
    if (caller.source !== Source.User) return this.#lookup(target, frame)
    const view = frame.windows.get(target)
    if (!view || (caller.output !== undefined && caller.output !== view.output)) return NO_WINDOW
    return view
  }
}
