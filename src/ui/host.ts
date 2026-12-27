import type { TouchKeysBuilder } from './accessory'
import type { TerminalAppearance } from '../terminal/appearance'
import type { ModeParts } from './shell/parts'
import type { CardLookValue, EngineInit, ShellModeValue, WmParts } from '../wm'
import type { PromptPresentation } from './prompt-view'
import { createShellHost as createPage } from './page-host'

export type { TerminalAppearance, TerminalPalette } from '../terminal/appearance'

/** Stable resource area. The host borrows these nodes until shutdown. */
export interface ShellRoots {
  readonly main: HTMLElement
  readonly stage: HTMLElement
  readonly console: HTMLElement
  readonly terminal: HTMLElement
}

export interface ShellOptions extends Pick<EngineInit, 'titleBarHeightPx'> {
  readonly roots: ShellRoots
  readonly mode: ShellModeValue
  readonly terminalAppearance?: TerminalAppearance
  readonly cardLook?: CardLookValue
  onCardLookChange?(look: CardLookValue): void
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

export interface ShellParts
  extends ModeParts, Pick<WmParts, 'frame' | 'dragHint' | 'picker' | 'animate'> {
  readonly prompts: PromptPresentation
  readonly touchKeys: TouchKeysBuilder
}

export interface ShellHost {
  attach(slots: ShellSlots, parts: ShellParts, signal?: AbortSignal): { dispose(): void }
  /** Resolves once boot is requested or a recoverable load error has been presented. */
  start(): Promise<void>
  /** Replace all terminal overrides. Omit the argument to restore the stock font and palette. */
  setTerminalAppearance(appearance?: TerminalAppearance): void
  /** Close the workspace and release the page. A presentation swap never calls this. */
  shutdown(): Promise<void>
}

export const createShellHost: (options: ShellOptions) => ShellHost = createPage
