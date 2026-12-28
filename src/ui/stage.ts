import type { MirrorSet, Session, ShellFailure } from '../session/session'
import type { ShellReadiness } from '../session/shell-startup'
import { HaltReason } from '../session/state'
import type { ByteOutput, TerminalDisplay } from '../session/terminal-display'
import type { HostedKeys } from '../shortcuts'
import type { TerminalAppearance, TerminalStyles } from '../terminal/appearance'
import type { KeyTarget, TouchKeys } from './accessory'
import type { ConfirmBar, ConfirmLayers } from './confirm-bar'
import type { ShellRoots, ShellSlots } from './host'
import type { StatusLine } from './status'

export const PowerMode = {
  PowerOff: HaltReason.PowerOff,
  Reboot: HaltReason.Reboot,
} as const
export type PowerModeValue = (typeof PowerMode)[keyof typeof PowerMode]

/** Valid only while the controls are attached. */
export interface StageBinding {
  readonly signal: AbortSignal
  readonly slots: ShellSlots
  readonly keys: TouchKeys
  readonly enabled: boolean
  fail(error: unknown): void
}

/** One stage lives for the page, including retries and presentation changes. */
export interface StageContext {
  readonly roots: ShellRoots
  readonly styles: TerminalStyles
  readonly signal: AbortSignal
  readonly bar: ConfirmBar
  readonly status: StatusLine
  readonly pageKeys: boolean
  session(): Session | undefined
  binding(): StageBinding | undefined
  enabled(): boolean
  restoreFocus(): void
  setTerminalAppearance(appearance?: TerminalAppearance): void
  controlChanged(): void
  shellChanged(readiness: ShellReadiness): void
  report(message: string): void
  notice(message: string, options?: { untilShell?: boolean }): void
  offerUpdate(session: Session, detail: string): void
  power(mode: PowerModeValue, confirm: boolean, reason?: string): void
}

export interface Stage<P> {
  readonly layers?: ConfirmLayers
  readonly shell: ShellReadiness
  /** Mount controls synchronously, returning this attachment's document shortcut scope. */
  present(binding: StageBinding, parts: P): HostedKeys
  open(signal: AbortSignal): Promise<void>
  /** The same display or log from open through the session's final drain. */
  readonly output: ByteOutput | TerminalDisplay
  readonly prepareFirstShell?: Session['prepareFirstShell']
  clear(): void
  visibleLines(): readonly string[]
  keyTarget(): KeyTarget | undefined
  restoreFocus(): void
  setInputEnabled(enabled: boolean): void
  fit?(): void
  mobile?(): boolean
  /** Begin or keep collecting typing for this attempt. */
  awaitFirst(): void
  connected?(session: Session): void
  booted(bootId: number): void
  follow(mirrors: MirrorSet | undefined): void
  /** End the current boot or follower, including any early input. Idempotent. */
  stopped(): void
  primaryExited?(failure?: ShellFailure): void
  setNewTerminalAvailable?(available: boolean): void
  /** True when a visible system log already shows this notice. */
  notice?(message: string): boolean
  dispose(): void | Promise<void>
}
