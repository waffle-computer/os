import { createSignal, type Accessor } from 'solid-js'
import {
  DismissReason,
  LayoutMode,
  LayoutConst,
  MAIN_OUTPUT,
  OVERVIEW_LAYER,
  Presentation,
  WmCommandKind as Op,
  WmShortcut,
  type WmFrame,
  type LayoutModeValue,
  type WmCommand,
} from '../wm'
import type { Windows } from './contracts'

export const layoutTitles = {
  [LayoutMode.Floating]: 'Floating',
  [LayoutMode.Tiling]: 'Tiling',
  [LayoutMode.Scrolling]: 'Scrolling',
}
export const layouts = [LayoutMode.Floating, LayoutMode.Tiling, LayoutMode.Scrolling]
const firstSpaces = 3
const initialized = new WeakSet<Windows['engine']>()
export const desktopNumber = (index: number) => 'Desktop ' + (index + 1)

export interface WindowTarget {
  readonly id: string
  readonly key: symbol
  current(): boolean
}

type WorkspaceHost = Pick<Windows, 'engine' | 'views' | 'setLayout'>

function fullScreenId(frame: WmFrame, output: string) {
  const id = frame.outputs.get(output)?.recentIds[0]
  if (id && frame.windows.get(id)?.fullscreen) return id
}

export class Workspaces {
  readonly frame: Accessor<WmFrame>
  readonly #wm: WorkspaceHost
  readonly #signal: AbortSignal
  readonly #registrations = createSignal(undefined, { equals: false })
  #serial = 0
  constructor(
    wm: WorkspaceHost,
    signal: AbortSignal,
    readonly outputId: string = MAIN_OUTPUT,
  ) {
    this.#wm = wm
    this.#signal = signal
    const [frame, set] = createSignal(wm.engine.frame.get())
    this.frame = frame
    wm.engine.frame.subscribe(set, signal)
    wm.views.onMountChange((id) => {
      if (wm.engine.get(id)?.output === outputId) this.#registrations[1](undefined)
    }, signal)
  }
  get primary() {
    return this.outputId === MAIN_OUTPUT
  }
  output() {
    return this.frame().outputs.get(this.outputId)!
  }
  current() {
    return this.currentFrame().outputs.get(this.outputId)!
  }
  currentFrame() {
    return this.#wm.engine.frame.get()
  }
  compact() {
    return this.output().viewport.width < LayoutConst.MobileBreakpointPx
  }
  phone() {
    return this.output().presentation === Presentation.Single
  }
  run(...commands: WmCommand[]) {
    if (this.#signal.aborted) return
    this.#wm.engine.run(commands)
    this.#wm.engine.frame.flush()
  }
  initialize(layout: LayoutModeValue) {
    if (this.#signal.aborted || initialized.has(this.#wm.engine)) return
    const { activeWorkspaceId, workspaces } = this.current()
    this.#wm.setLayout(layout, this.outputId)
    if (workspaces.length === 1) {
      for (let i = 1; i < firstSpaces; i++) this.add()
      this.select(activeWorkspaceId)
    }
    this.#wm.engine.frame.flush()
    initialized.add(this.#wm.engine)
  }
  add() {
    let workspaceId: string
    do workspaceId = 'desk-' + ++this.#serial
    while (this.current().workspaces.some((s) => s.id === workspaceId))
    this.run({ kind: Op.CreateWorkspace, output: this.outputId, workspaceId })
  }
  remove(workspaceId: string) {
    this.run({ kind: Op.RemoveWorkspace, output: this.outputId, workspaceId })
  }
  select(workspaceId: string) {
    this.run({ kind: Op.SelectWorkspace, output: this.outputId, workspaceId })
  }
  step(delta: -1 | 1) {
    const { activeWorkspaceId, workspaces } = this.current()
    const index = workspaces.findIndex((s) => s.id === activeWorkspaceId)
    const next = workspaces[index + delta]
    if (next) this.select(next.id)
  }
  /** Keep a displayed action bound to the original registration through menu dismissal. */
  capture(id: string): WindowTarget {
    // Refresh rendered tasks when a registration changes. Retained actions keep their original key.
    this.#registrations[0]()
    const { engine, views } = this.#wm
    const mount = views.mountOf(id)
    const key = views.mountKey(id) ?? Symbol()
    return {
      id,
      key,
      current: () =>
        !this.#signal.aborted &&
        engine.canRunImmediately &&
        mount !== undefined &&
        views.mountKey(id) === key &&
        views.registered(id, mount) === this.outputId,
    }
  }
  fullScreenTarget() {
    const id = fullScreenId(this.frame(), this.outputId)
    return id ? this.capture(id) : undefined
  }

  exitFullScreen(doc: Document, target: WindowTarget) {
    const { engine, views } = this.#wm
    const { id } = target
    const current = () =>
      target.current() &&
      fullScreenId(this.currentFrame(), this.outputId) === id &&
      views.mountOf(id)?.ownerDocument === doc &&
      !engine.layers.some((layer) => layer.holdsFocus)
    if (!views.canExecuteCommand(doc) || !current()) return false
    if (engine.focusedId !== id) this.run({ kind: Op.Focus, id })
    // A focus effect may have changed the front window or replaced the mount.
    if (engine.focusedId !== id || !current()) return false
    return views.executeCommand(doc, WmShortcut.ToggleFullscreen, id)
  }

  close(target: WindowTarget) {
    if (target.current()) this.run({ kind: Op.Close, id: target.id })
  }
  focus(target: WindowTarget | string) {
    if (typeof target !== 'string' && !target.current()) return
    const id = typeof target === 'string' ? target : target.id
    const { windows, layers } = this.currentFrame()
    const w = windows.get(id)
    if (w?.output !== this.outputId) return
    const commands: WmCommand[] = [
      { kind: Op.SelectWorkspace, output: this.outputId, workspaceId: w.workspaceId },
      { kind: Op.Focus, id },
    ]
    if (layers.some((layer) => layer.id === OVERVIEW_LAYER.id))
      commands.unshift({
        kind: Op.DismissLayer,
        id: OVERVIEW_LAYER.id,
        reason: DismissReason.Owner,
      })
    this.run(...commands)
  }
  move(windowId: string, workspaceId: string) {
    if (this.#wm.engine.get(windowId)?.output === this.outputId)
      this.run({ kind: Op.MoveToWorkspace, windowId, workspaceId })
  }
  reorder(workspaceId: string, index: number) {
    this.run({ kind: Op.ReorderWorkspace, output: this.outputId, workspaceId, index })
  }
}
