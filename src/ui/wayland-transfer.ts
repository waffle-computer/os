import type { CompositorHost } from '../compositor/host'
import { MAIN_OUTPUT, Presentation, WindowKind, WmCommandKind } from '../wm'
import {
  isSelectedOnOutput,
  type DesktopOutput,
  type OutputRetirementFallback,
  type OutputRetirementParticipant,
} from './shell/outputs'
import type { ShellWm } from './shell/wm'

interface ReturningWaylandWindow {
  readonly id: string
  readonly mount: HTMLElement
}

interface ActiveMove {
  readonly id: string
  readonly compositor: CompositorHost
  readonly mount: HTMLElement
  readonly source: DesktopOutput
  readonly target: DesktopOutput
  retiredToMain: boolean
}

/**
 * Coordinates cross-desktop Wayland window moves and grouped secondary-desktop retirement
 * recovery using `CompositorHost.moveWindowToDocument` (`DisplaySurface.rebindSink`).
 */
export class WaylandTransfers implements OutputRetirementParticipant {
  readonly #wm: Pick<ShellWm, 'engine' | 'views' | 'outputs'>
  readonly #compositor: () => CompositorHost | undefined
  readonly #inFlight = new Map<string, ActiveMove>()
  readonly #recovering = new Set<string>()

  constructor(
    wm: Pick<ShellWm, 'engine' | 'views' | 'outputs'>,
    compositor: () => CompositorHost | undefined,
  ) {
    this.#wm = wm
    this.#compositor = compositor
    wm.outputs.registerRetirement(this, wm.outputs.main.lifetime)
    wm.outputs.main.lifetime.addEventListener(
      'abort',
      () => {
        this.#inFlight.clear()
        this.#recovering.clear()
      },
      { once: true },
    )
  }

  /** The menu holds focus while drawing. Its action belongs to one registration on one boot. */
  choice(id: string, source: DesktopOutput, target: DesktopOutput, active: () => boolean) {
    const { engine, views, outputs } = this.#wm
    const compositor = this.#compositor()
    const mount = views.mountOf(id)
    const key = views.mountKey(id)
    if (!compositor || !mount || !key || source === target) return
    const eligible = () => {
      if (!active() || source.lifetime.aborted || target.lifetime.aborted) return false
      if (!source.stage.isConnected || !target.stage.isConnected) return false
      if (outputs.get(source.id) !== source || outputs.get(target.id) !== target) return false
      return (
        engine.frame.get().outputs.get(target.id)?.presentation === Presentation.Windows &&
        isSelectedOnOutput(engine, source.id, id) &&
        engine.get(id)?.kind === WindowKind.Wayland &&
        views.mountKey(id) === key &&
        views.registered(id, mount) === source.id &&
        source.stage.contains(mount) &&
        this.#compositor() === compositor &&
        compositor.canMoveWindow(id, mount)
      )
    }
    if (!eligible()) return
    const move = () => {
      // Reading either document can retire an output. Recheck the choice after both reads.
      if (!source.current() || !target.current() || !eligible()) return
      if (engine.layers.length || engine.focusedId !== id) return
      if (
        !views.canExecuteCommand(mount.ownerDocument) ||
        !views.canExecuteCommand(target.stage.ownerDocument)
      )
        return
      return this.move(id, target.id)
    }
    return { moveKey: key, move }
  }

  /** Moves a live Wayland window to `outputId`, rebinding its surface canvases cleanly. */
  async move(windowId: string, outputId: string): Promise<boolean> {
    if (this.#inFlight.has(windowId) || this.#recovering.has(windowId)) return false
    const compositor = this.#compositor()
    const target = this.#wm.outputs.get(outputId)
    const record = this.#wm.engine.get(windowId)
    if (!compositor || !target?.current() || record?.kind !== WindowKind.Wayland) return false
    const source = this.#wm.outputs.get(record.output)
    const mount = this.#wm.views.mountOf(windowId)
    if (!source || !mount) return false
    if (source.id === target.id) return true
    if (!this.#wm.views.unregisterMount(windowId, mount)) return false

    const active: ActiveMove = {
      id: windowId,
      compositor,
      mount,
      source,
      target,
      retiredToMain: false,
    }
    this.#inFlight.set(windowId, active)
    try {
      compositor.retireWindowSeat(windowId)
      const moved = await this.#moveSurface(compositor, windowId, target.stage.ownerDocument)
      if (active.retiredToMain) return false
      if (!moved || this.#compositor() !== compositor || !target.current()) {
        await this.#rollback(active)
        return false
      }
      const finished = this.#finishMove(active)
      if (!finished && !active.retiredToMain) await this.#rollback(active)
      return finished
    } finally {
      if (this.#inFlight.get(windowId) === active) this.#inFlight.delete(windowId)
    }
  }

  /** Synchronous Phase 1 freeze without disturbing focused DOM in a dying WebKit document. */
  retire(output: DesktopOutput): OutputRetirementFallback | void {
    const compositor = this.#compositor()
    if (!compositor) return
    compositor.retireDocument(output.stage.ownerDocument, true)
    const returning = this.#collectReturning(output, compositor)
    if (returning.length === 0) return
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

  #collectReturning(output: DesktopOutput, compositor: CompositorHost): ReturningWaylandWindow[] {
    const list: ReturningWaylandWindow[] = []
    for (const id of this.#wm.engine.windowIds) {
      const win = this.#wm.engine.get(id)
      if (win?.kind !== WindowKind.Wayland || win.output !== output.id) continue
      const mount = this.#takeRetiringMount(id, output, compositor)
      if (mount) list.push({ id, mount })
    }
    return list
  }

  #takeRetiringMount(
    id: string,
    output: DesktopOutput,
    compositor: CompositorHost,
  ): HTMLElement | null {
    const mounted = this.#wm.views.mountOf(id)
    if (mounted) return mounted
    const active = this.#inFlight.get(id)
    if (!active || active.compositor !== compositor || active.source.id !== output.id) return null
    active.retiredToMain = true
    this.#inFlight.delete(id)
    return active.mount
  }

  #finishMove({ compositor, id, mount, target }: ActiveMove): boolean {
    const current = this.#wm.engine.get(id)
    if (!current || current.kind !== WindowKind.Wayland || this.#wm.views.mountOf(id)) {
      return false
    }
    if (current.output !== target.id) {
      this.#wm.engine.run([{ kind: WmCommandKind.MoveToOutput, windowId: id, output: target.id }])
      this.#wm.engine.frame.flush()
    }
    if (!target.current() || this.#wm.engine.get(id)?.output !== target.id) return false
    return this.#attachMount(compositor, id, mount)
  }

  async #rollback(active: ActiveMove): Promise<void> {
    const { compositor, id, mount, source } = active
    if (active.retiredToMain || this.#compositor() !== compositor || !source.current()) return
    if (this.#wm.engine.get(id)?.output !== source.id || this.#wm.views.mountOf(id)) return
    await this.#moveSurface(compositor, id, source.stage.ownerDocument)
    if (active.retiredToMain || this.#compositor() !== compositor || !source.current()) return
    if (this.#wm.engine.get(id)?.output !== source.id || this.#wm.views.mountOf(id)) return
    if (mount.ownerDocument !== source.stage.ownerDocument) return
    this.#attachMount(compositor, id, mount)
  }

  async #recoverToMain(
    compositor: CompositorHost,
    { id, mount }: ReturningWaylandWindow,
  ): Promise<void> {
    const main = this.#wm.outputs.main
    if (this.#compositor() !== compositor || !main.current()) return
    if (this.#wm.engine.get(id)?.output !== MAIN_OUTPUT || this.#wm.views.mountOf(id)) return
    this.#recovering.add(id)
    try {
      await this.#moveSurface(compositor, id, main.stage.ownerDocument)
      if (this.#compositor() !== compositor || !main.current()) return
      if (this.#wm.engine.get(id)?.output !== MAIN_OUTPUT || this.#wm.views.mountOf(id)) return
      if (mount.ownerDocument !== main.stage.ownerDocument) return
      this.#attachMount(compositor, id, mount)
    } catch {
      // Isolate per-window async recovery failures so sibling windows still recover cleanly.
    } finally {
      this.#recovering.delete(id)
    }
  }

  async #moveSurface(
    compositor: CompositorHost,
    windowId: string,
    doc: Document,
  ): Promise<boolean> {
    try {
      return await compositor.moveWindowToDocument(windowId, doc)
    } catch {
      return false
    }
  }

  #attachMount(compositor: CompositorHost, id: string, mount: HTMLElement): boolean {
    this.#wm.views.registerMount(id, mount)
    const mounted = this.#wm.views.refreshMount(id, mount)
    if (!mounted) {
      this.#wm.views.unregisterMount(id, mount)
      return false
    }
    compositor.restoreWindowSeat(id, this.#wm.engine.focusedId === id)
    return true
  }
}
