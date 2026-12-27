import { createSignal, type Accessor } from 'solid-js'
import {
  LayoutMode,
  LayoutConst,
  MAIN_OUTPUT,
  Presentation,
  WmCommandKind as Op,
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
const output = MAIN_OUTPUT
const firstSpaces = 3
const initialized = new WeakSet<Windows['engine']>()
export const desktopNumber = (index: number) => 'Desktop ' + (index + 1)

export interface WindowTarget {
  readonly id: string
  current(): boolean
}

export class Workspaces {
  readonly frame: Accessor<WmFrame>
  readonly #wm: Windows
  readonly #signal: AbortSignal
  #serial = 0
  constructor(wm: Windows, signal: AbortSignal) {
    this.#wm = wm
    this.#signal = signal
    const [frame, set] = createSignal(wm.engine.frame.get())
    this.frame = frame
    wm.engine.frame.subscribe(set, signal)
  }
  output() {
    return this.frame().outputs.get(output)!
  }
  current() {
    return this.#wm.engine.frame.get().outputs.get(output)!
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
    this.#wm.setLayout(layout)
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
    this.run({ kind: Op.CreateWorkspace, output, workspaceId })
  }
  remove(workspaceId: string) {
    this.run({ kind: Op.RemoveWorkspace, output, workspaceId })
  }
  select(workspaceId: string) {
    this.run({ kind: Op.SelectWorkspace, output, workspaceId })
  }
  step(delta: -1 | 1) {
    const { activeWorkspaceId, workspaces } = this.current()
    const index = workspaces.findIndex((s) => s.id === activeWorkspaceId)
    const next = workspaces[index + delta]
    if (next) this.select(next.id)
  }
  /** A terminal number can return with a different mount after the command menu opened. */
  capture(id: string): WindowTarget {
    const { views } = this.#wm
    const mount = views.mountOf(id)
    return {
      id,
      current: () =>
        !this.#signal.aborted && mount !== undefined && views.registered(id, mount) === output,
    }
  }
  focus(id: string) {
    const w = this.#wm.engine.frame.get().windows.get(id)
    if (w?.output !== output) return
    this.run(
      { kind: Op.SelectWorkspace, output, workspaceId: w.workspaceId },
      { kind: Op.Focus, id },
    )
  }
  move(windowId: string, workspaceId: string) {
    this.run({ kind: Op.MoveToWorkspace, windowId, workspaceId })
  }
  reorder(workspaceId: string, index: number) {
    this.run({ kind: Op.ReorderWorkspace, output, workspaceId, index })
  }
}
