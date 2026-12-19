import type { Session } from '../../session/session'
import type { ShellReadiness } from '../../session/shell-startup'
import type { View } from '../../terminal/terminal'
import type { LayerEntry } from '../../wm'
import type { ConfirmBar } from '../confirm-bar'
import type { Terminals } from '../terminals'
import type { ShellWm } from './wm'

type SessionPowerMode = Parameters<Session['requestPowerAction']>[0]

/** Power requests the shell sends to the guest's PID 1. */
export const PowerMode = {
  PowerOff: 'poweroff',
  Reboot: 'reboot',
} as const satisfies Record<string, SessionPowerMode>

export type PowerModeValue = (typeof PowerMode)[keyof typeof PowerMode]

/** What a shell mode gets from the shared wiring in `desktop.ts`. */
export interface ShellUiContext {
  readonly main: HTMLElement
  readonly stage: HTMLElement
  /** Holds `/dev/console` in every placement. */
  readonly console: HTMLElement
  /** The row of touch keys under the stage. */
  readonly touchKeys: HTMLElement
  readonly wm: ShellWm
  readonly terminals: Terminals
  readonly bar: ConfirmBar
  readonly signal: AbortSignal
  /** Opens a terminal window on the live boot; its id, or `null` when none opened. */
  newTerminal(): Promise<string | null>
  confirmClipboard(): void
  /** With `confirm`, asks first when GUI clients would be closed. */
  power(mode: PowerModeValue, confirm: boolean): void
}

/** The parts of the shell that differ between Console mode and Desktop mode. */
export interface ShellUi {
  /** A new boot is live, and its first terminal's shell is `Starting`. */
  booted(): void
  /** Whether the terminal in view takes typing changed. */
  shellChanged(readiness: ShellReadiness): void
  /** No shell is live: booting, stopping or recovering. */
  stopped(): void
  /** The session status changed. */
  status(text: string): void
  /** The console's own shell exited. */
  consoleExited(): void
  /** The console has something to say, or nothing else is left: it comes in front. */
  errorShown(): void
  toggleConsole(): void
  /** The window manager asked for a new terminal (its chord or the phone overview). */
  newTerminal(): void
  /** The overview chord: opens or closes the phone overview; `false` leaves the key alone. */
  toggleOverview(): boolean
  /** A layer this mode owns closed; `false` when it is not one of its own. */
  layerDismissed(layer: LayerEntry): boolean
  /** No window has focus any more. */
  focusCleared(): void
  /** The terminal the user is looking at. */
  visibleView(): View
  /** Whether `/dev/console` is what the user is looking at. */
  consoleInFront(): boolean
  setPendingClipboard(pending: boolean): void
}
