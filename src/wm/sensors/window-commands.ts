import type { CommandHandler } from '@shaulavo/hotkeys'
import { LayoutMode, WindowStateKey, type LayoutModeValue } from '../contract'
import { WmCommandKind, type WmCommand } from '../engine/commands'
import { MAIN_OUTPUT, ShellMode } from '../engine/model'
import {
  ARRANGE_ENTRIES,
  WM_CATALOGUE,
  WmShortcut,
  type ArrangeEntry,
  type CatalogueEntry,
} from './catalogue'
import type { WmEngine } from '../engine/engine'
import { SHELL_KEY_CONTEXT } from './shortcuts'

export const LAYOUT_CYCLE: readonly LayoutModeValue[] = [
  LayoutMode.Floating,
  LayoutMode.Scrolling,
  LayoutMode.Tiling,
]

type CommandId = CatalogueEntry['id']
const LIVE_FOCUS = Symbol('live-focus')
const catalogue = new Map(WM_CATALOGUE.map((entry) => [entry.id, entry]))
const arrangements = new Map<CommandId, ArrangeEntry>(
  ARRANGE_ENTRIES.map((entry) => [entry.id, entry]),
)

export interface WindowCommandOptions {
  readonly engine: Pick<WmEngine, 'focusedId' | 'shell' | 'layoutOf' | 'run'>
  readonly output: string
  readonly local: (id: string) => boolean
  readonly onNewTerminal: () => void
  /** Opens or closes the phone overview; `false` leaves the key to the page. */
  readonly onToggleOverview: () => boolean
  /** The phone's focused card can take an arrangement shortcut. */
  readonly arrangeTarget: () => string | null
}

/** One executor per presentation. Only a shortcut can ask it to resolve focus at dispatch. */
export class WindowCommands {
  readonly #options: WindowCommandOptions

  constructor(options: WindowCommandOptions) {
    this.#options = options
  }

  handlers(): Record<string, CommandHandler<KeyboardEvent>> {
    const handler =
      (id: CommandId): CommandHandler<KeyboardEvent> =>
      (event) => {
        if (event.input?.repeat) return false
        const ran = this.execute(id, LIVE_FOCUS)
        // Other WM keys stay reserved even on an empty desktop.
        return ran || id !== WmShortcut.ToggleOverview
      }
    return Object.fromEntries(WM_CATALOGUE.map(({ id }) => [id, handler(id)]))
  }

  execute(id: CommandId, intended: string | null | typeof LIVE_FOCUS): boolean {
    const { engine, output, onNewTerminal, onToggleOverview } = this.#options
    const entry = catalogue.get(id)
    if (!entry || (entry.context && entry.context !== SHELL_KEY_CONTEXT[engine.shell])) return false
    if (id === WmShortcut.NewTerminal) {
      onNewTerminal()
      return true
    }
    if (id === WmShortcut.ToggleOverview) return output === MAIN_OUTPUT && onToggleOverview()
    if (id === WmShortcut.CycleLayout) {
      const current = engine.layoutOf(output) ?? LayoutMode.Floating
      const layout = LAYOUT_CYCLE[(LAYOUT_CYCLE.indexOf(current) + 1) % LAYOUT_CYCLE.length]!
      return this.#run({ kind: WmCommandKind.SetLayout, output, layout })
    }

    if (intended !== LIVE_FOCUS && intended !== engine.focusedId) return false
    const target = intended === LIVE_FOCUS ? this.#liveTarget(id) : intended
    return this.#window(id, target)
  }

  #liveTarget(id: CommandId): string | null {
    return arrangements.has(id) ? this.#options.arrangeTarget() : this.#options.engine.focusedId
  }

  #window(id: CommandId, target: string | null): boolean {
    const { engine, output, local } = this.#options
    if (id === WmShortcut.FocusPrev || id === WmShortcut.FocusNext) {
      if (engine.shell === ShellMode.Console && output !== MAIN_OUTPUT) return false
      if (engine.shell !== ShellMode.Console && (target === null || !local(target))) return false
      return this.#run({
        kind: WmCommandKind.FocusAdjacent,
        delta: id === WmShortcut.FocusPrev ? -1 : 1,
      })
    }
    if (target === null || !local(target)) return false
    if (id === WmShortcut.CloseFocused) return this.#run({ kind: WmCommandKind.Close, id: target })
    if (id === WmShortcut.ToggleMaximize || id === WmShortcut.ToggleFullscreen) {
      const state =
        id === WmShortcut.ToggleMaximize ? WindowStateKey.Maximized : WindowStateKey.Fullscreen
      return this.#run({ kind: WmCommandKind.ToggleState, id: target, state })
    }
    const arrange = arrangements.get(id)
    return arrange !== undefined && this.#run(arrange.command(target))
  }

  #run(command: WmCommand): boolean {
    this.#options.engine.run([command])
    return true
  }
}
