import type { ShellReadiness } from '../../session/shell-startup'
import type { CardLookValue, LayoutModeValue, WindowView, WmPartView } from '../../wm'

type Button = (button: HTMLButtonElement) => () => void
type LayoutButton = (button: HTMLButtonElement, layout: LayoutModeValue) => () => void

export interface ShellAvailability {
  /** Either the local boot or a group of shared terminals is on stage. */
  readonly live: boolean
  readonly following: boolean
}

export interface ShellModel extends ShellAvailability {
  readonly readiness: ShellReadiness
  readonly status: string
  readonly focused: WindowView | undefined
  readonly pendingClipboard: boolean
}

export interface LauncherModel extends ShellAvailability {
  readonly newTerminalAvailable: boolean
  readonly phone: boolean
  readonly layout: LayoutModeValue
  readonly cardLook: CardLookValue
  readonly launcherOpen: boolean
}

export interface DesktopDestination {
  readonly id: string
  readonly name: string
  move(): void
}

export interface DesktopModel extends ShellModel, LauncherModel {
  readonly secondaryName?: string
  readonly dragHint?: string
  readonly destinations?: readonly DesktopDestination[]
  readonly title: string
  readonly front: WindowView | undefined
  readonly frontTitle: string
  readonly windowCount: number
  readonly overviewOpen: boolean
  readonly empty: boolean
  readonly shortcuts: {
    readonly newTerminal: string | null
    readonly toggleOverview: string | null
  }
}

export interface ModeContext<Model, Bindings> {
  readonly slot: HTMLElement
  readonly signal: AbortSignal
  readonly model: Model
  readonly bind: Bindings
}

type Builder<M, B> = (context: ModeContext<M, B>) => WmPartView<M>

export type TopBarBuilder = Builder<
  DesktopModel,
  {
    toggleLauncher: Button
    newTerminal: Button
    setLayout: LayoutButton
    confirmClipboard: Button
    exitFullscreen: Button
    toggleOverview: Button
  }
>

export type LauncherBuilder = Builder<
  LauncherModel,
  {
    newTerminal: Button
    setLayout: LayoutButton
    openDesktop: Button
    setCardLook(button: HTMLButtonElement, look: CardLookValue): () => void
    reboot: Button
    powerOff: Button
  }
>

export type EmptyHintBuilder = Builder<DesktopModel, { newTerminal: Button }>

export interface ConsoleModeModel extends ShellModel {
  /** `false` while a followed page shares no console. */
  readonly consoleAvailable: boolean
  readonly consoleInFront: boolean
  readonly canCycle: boolean
}

export type ConsoleBuilder = Builder<
  ConsoleModeModel,
  { focusConsole: Button; nextTerminal: Button }
>

export interface ModeParts {
  readonly topBar: TopBarBuilder
  readonly launcher: LauncherBuilder
  readonly emptyHint: EmptyHintBuilder
  readonly consoleMode: ConsoleBuilder
}
