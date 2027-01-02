import type { Destination, LayoutModeValue, WindowRect, WmCommand } from '../wm'
import type { Command } from './declaration'

export const Kind = { Look: 'look', Change: 'change', Effect: 'effect' } as const
export type Kind = (typeof Kind)[keyof typeof Kind]

export const Source = { User: 'user', Guest: 'guest', Browser: 'browser' } as const
export type Source = (typeof Source)[keyof typeof Source]

export const Application = {
  Terminal: 'Terminal',
  Files: 'Files',
  Settings: 'Settings',
  Editor: 'Editor',
} as const
export type Application = (typeof Application)[keyof typeof Application]

export interface Caller {
  readonly source: Source
  readonly signal: AbortSignal
  readonly cwd?: string
  readonly terminal?: string
  readonly output?: string
  current(): boolean
}

/** Only a local interaction can supply an atomic group of WM commands. */
interface WindowInput {
  readonly target?: string
  readonly batch?: readonly WmCommand[]
}

export interface OpenInput {
  readonly app?: string
  readonly path?: string
  readonly additional?: boolean
  readonly page?: string
  readonly output?: string
}

export type ListInput = Record<string, never>
export type FocusInput = WindowInput
export interface PlaceInput extends WindowInput {
  readonly to: Destination
}
export interface ThemeInput {
  readonly theme: string
}

export interface WindowInfo {
  readonly id: string
  readonly title: string
  readonly app: string
  readonly desktop: string
  readonly output: string
  readonly focused: boolean
  readonly hidden: boolean
  readonly rect: WindowRect
}

export interface OutputInfo {
  readonly id: string
  readonly layout: LayoutModeValue
}

export interface Listing {
  readonly windows: readonly WindowInfo[]
  readonly desktops: readonly { id: string; output: string; active: boolean }[]
  readonly outputs: readonly OutputInfo[]
  readonly apps: readonly string[]
}

export type CommandValue = WindowRect | string | null
export type Result =
  | ({
      readonly ok: true
      readonly target?: string
      readonly changed?: boolean
      readonly before?: CommandValue
      readonly after?: CommandValue
      readonly help?: string
    } & Partial<Listing>)
  | { readonly ok: false; readonly error: string; readonly usage?: boolean }

export const refused = (error: string): Result => ({ ok: false, error })
export const invalid = (error: string): Result => ({ ok: false, error, usage: true })

export type Outcome = Result | Promise<Result>
export type Dispatch = <Input>(command: Command<Input>, input: NoInfer<Input>) => Outcome

export interface CommandContext extends Caller {
  /** The stable public ID of a live internal window. */
  windowId(id: string): string | undefined
  dispatch: Dispatch
}

export type Handler<Input> = (input: Input, context: CommandContext) => Outcome
