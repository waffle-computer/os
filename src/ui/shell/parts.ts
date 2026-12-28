import type { ShellReadiness } from '../../session/shell-startup'
import type { CardLookValue, LayoutModeValue, WindowView } from '../../wm'
import type { ControlBuilder } from './controls'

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
  readonly focused: WindowView | undefined
  readonly pendingClipboard: boolean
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

export type TopBarBuilder = ControlBuilder<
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

export type LauncherBuilder = ControlBuilder<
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

export type EmptyHintBuilder = ControlBuilder<DesktopModel, { newTerminal: Button }>

export interface ConsoleModeModel extends ShellModel {
  /** `false` while a followed page shares no console. */
  readonly consoleAvailable: boolean
  readonly consoleInFront: boolean
  readonly canCycle: boolean
}

export type ConsoleBuilder = ControlBuilder<
  ConsoleModeModel,
  { focusConsole: Button; nextTerminal: Button }
>

export interface DesktopModeParts {
  readonly topBar: TopBarBuilder
  readonly launcher: LauncherBuilder
  readonly emptyHint: EmptyHintBuilder
}
