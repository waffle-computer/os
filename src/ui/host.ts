import type { DesktopBoot } from '../session/session'
import type { ShellMode } from '../shell-mode'
import type { TerminalAppearance } from '../terminal/appearance'
import type { WmParts } from '../wm'
import type { TouchKeysBuilder } from './accessory'
import { createShellHost as createPage } from './page-host'
import type { PromptPresentation } from './prompt-view'
import type { ConsoleBuilder, DesktopModeParts } from './shell/parts'
import type { Stage, StageContext } from './stage'

export type { TerminalAppearance, TerminalPalette } from '../terminal/appearance'
export type { Stage, StageBinding, StageContext } from './stage'

/** Stable resource area. The host borrows these nodes until shutdown. */
export interface ShellRoots {
  readonly main: HTMLElement
  readonly stage: HTMLElement
  readonly console: HTMLElement
  readonly terminal: HTMLElement
}

export interface ShellOptions<P extends ShellParts> {
  readonly roots: ShellRoots
  readonly target: ShellTarget<P>
  readonly terminalAppearance?: TerminalAppearance
  /** A mounted view failed after attach returned. It has retired and a replacement may attach. */
  onPresentationError?(cause: unknown): void
  /** Optional pre-boot firmware menu entry shown on the Halted banner. */
  readonly onBootMenu?: () => void
  /** Also route shortcuts when focus is on the otherwise empty page. */
  readonly pageKeys?: boolean
}

/** These leaves may be replaced after disposing a presentation. */
export interface ShellSlots {
  readonly touchKeys: HTMLElement
  readonly status: HTMLElement
}

export interface ShellParts {
  readonly prompts: PromptPresentation
  readonly touchKeys: TouchKeysBuilder
}

export interface DesktopParts
  extends
    ShellParts,
    DesktopModeParts,
    Pick<WmParts, 'frame' | 'dragHint' | 'picker' | 'animate'> {}

export interface ConsoleParts extends ShellParts {
  readonly consoleMode: ConsoleBuilder
}

export type ShellTarget<P extends ShellParts> = {
  readonly defaults: P
  create(context: StageContext): Stage<P>
} & (
  | { readonly mode: typeof ShellMode.Console; readonly desktop?: never }
  | { readonly mode: typeof ShellMode.Desktop; readonly desktop: DesktopBoot }
)

export interface ShellHost<P extends ShellParts> {
  attach(slots: ShellSlots, parts: P, signal?: AbortSignal): { dispose(): void }
  /** Resolves once boot is requested or a recoverable load error has been presented. */
  start(): Promise<void>
  /** Replace all terminal overrides. Omit the argument to restore the stock font and palette. */
  setTerminalAppearance(appearance?: TerminalAppearance): void
  /** Close the workspace and release the page. A presentation swap never calls this. */
  shutdown(): Promise<void>
}

export const createShellHost: <P extends ShellParts>(options: ShellOptions<P>) => ShellHost<P> =
  createPage
