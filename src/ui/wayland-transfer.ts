import type { CompositorHost } from '../compositor/host'
import { MAIN_OUTPUT, WindowKind, WmCommandKind } from '../wm'
import type {
  DesktopOutput,
  OutputRetirementFallback,
  OutputRetirementParticipant,
} from './shell/outputs'
import type { ShellWm } from './shell/wm'

interface ReturningWaylandWindow {
  readonly id: string
  readonly mount: HTMLElement
}

/**
 * Coordinates cross-desktop Wayland window moves and grouped secondary-desktop retirement
 * recovery using `CompositorHost.moveWindowToDocument` (`DisplaySurface.rebindSink`).
 */
export class WaylandTransfers implements OutputRetirementParticipant {
  readonly #wm: Pick<ShellWm, 'engine' | 'views' | 'outputs'>
  readonly #compositor: () => CompositorHost | undefined
  readonly #inFlight = new Set<string>()

  constructor(
    wm: Pick<ShellWm, 'engine' | 'views' | 'outputs'>,
    compositor: () => CompositorHost | undefined,
  ) {
    this.#wm = wm
    this.#compositor = compositor
    wm.outputs.registerRetirement(this, wm.outputs.main.lifetime)
    wm.outputs.main.lifetime.addEventListener('abort', () => this.#inFlight.clear(), { once: true })
  }

  /** Moves a live Wayland window to `outputId`, rebinding its surface canvases cleanly. */
  async move(windowId: string, outputId: string): Promise<boolean> {
    if (this.#inFlight.has(windowId)) return false
    const compositor = this.#compositor()
    const target = this.#wm.outputs.get(outputId)
    const record = this.#wm.engine.get(windowId)
    if (!compositor || !target?.current() || record?.kind !== WindowKind.Wayland) return false
    const source = this.#wm.outputs.get(record.output)
    const mount = this.#wm.views.mountOf(windowId)
    if (!source || !mount) return false
    if (source.id === target.id) return true

    this.#inFlight.add(windowId)
    try {
      compositor.retireWindowSeat(windowId)
      if (!this.#wm.views.unregisterMount(windowId, mount)) return false
      const moved = await compositor.moveWindowToDocument(windowId, target.stage.ownerDocument)
      if (!moved || this.#compositor() !== compositor || !target.current()) {
        await this.#rollback(compositor, windowId, mount, source)
        return false
      }
      return this.#finishMove(compositor, windowId, mount, target)
    } finally {
      this.#inFlight.delete(windowId)
    }
  }

  /** Synchronous Phase 1 freeze without disturbing focused DOM in a dying WebKit document. */
  retire(output: DesktopOutput): OutputRetirementFallback | void {
    const compositor = this.#compositor()
    if (!compositor) return
    const returning = this.#collectReturning(output.id)
    if (returning.length === 0) return
    compositor.retireDocument(output.stage.ownerDocument, true)
    for (const { id, mount } of returning) {
      this.#wm.views.unregisterMount(id, mount)
    }
    return {
      fallback: () => {
        for (const entry of returning) {
          void this.#recoverToMain(compositor, entry)
        }
      },
      restoreFocus: (focusedId) => {
        if (this.#compositor() !== compositor) return
        if (returning.some((entry) => entry.id === focusedId)) {
          compositor.restoreWindowDomFocus(focusedId)
        }
      },
    }
  }

  #collectReturning(outputId: string): ReturningWaylandWindow[] {
    const list: ReturningWaylandWindow[] = []
    for (const id of this.#wm.engine.windowIds) {
      const win = this.#wm.engine.get(id)
      if (win?.kind !== WindowKind.Wayland || win.output !== outputId) continue
      const mount = this.#wm.views.mountOf(id)
      if (mount) list.push({ id, mount })
    }
    return list
  }

  #finishMove(
    compositor: CompositorHost,
    windowId: string,
    mount: HTMLElement,
    target: DesktopOutput,
  ): boolean {
    const current = this.#wm.engine.get(windowId)
    if (!current || current.kind !== WindowKind.Wayland || this.#wm.views.mountOf(windowId)) {
      return false
    }
    if (current.output !== target.id) {
      this.#wm.engine.run([{ kind: WmCommandKind.MoveToOutput, windowId, output: target.id }])
      this.#wm.engine.frame.flush()
    }
    if (!target.current() || this.#wm.engine.get(windowId)?.output !== target.id) return false
    this.#wm.views.registerMount(windowId, mount)
    const mounted = this.#wm.views.refreshMount(windowId, mount)
    if (mounted && this.#wm.engine.focusedId === windowId) {
      compositor.handleWindowFocusChanged(windowId, true)
    }
    return mounted
  }

  async #rollback(
    compositor: CompositorHost,
    windowId: string,
    mount: HTMLElement,
    source: DesktopOutput,
  ): Promise<void> {
    if (this.#compositor() !== compositor || !source.current()) return
    if (this.#wm.engine.get(windowId)?.output !== source.id) return
    if (this.#wm.views.mountOf(windowId)) return
    const ok = await compositor.moveWindowToDocument(windowId, source.stage.ownerDocument)
    if (!ok || !source.current() || this.#wm.views.mountOf(windowId)) return
    if (this.#wm.engine.get(windowId)?.output !== source.id) return
    this.#wm.views.registerMount(windowId, mount)
    this.#wm.views.refreshMount(windowId, mount)
  }

  async #recoverToMain(
    compositor: CompositorHost,
    { id, mount }: ReturningWaylandWindow,
  ): Promise<void> {
    const main = this.#wm.outputs.main
    if (this.#compositor() !== compositor || !main.current()) return
    if (this.#wm.engine.get(id)?.output !== MAIN_OUTPUT) return
    const ok = await compositor.moveWindowToDocument(id, main.stage.ownerDocument)
    if (!ok || this.#compositor() !== compositor || !main.current()) return
    if (this.#wm.engine.get(id)?.output !== MAIN_OUTPUT || this.#wm.views.mountOf(id)) return
    this.#wm.views.registerMount(id, mount)
    const mounted = this.#wm.views.refreshMount(id, mount)
    if (mounted && this.#wm.engine.focusedId === id) {
      compositor.handleWindowFocusChanged(id, true)
    }
  }
}
