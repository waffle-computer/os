import type { Destination, WindowRect, WmCommand } from '../wm'

export const Action = {
  List: 'list',
  Place: 'window place',
  Focus: 'window focus',
  Theme: 'set theme',
  Open: 'open',
} as const
export type Action = (typeof Action)[keyof typeof Action]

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

export interface Inputs {
  [Action.List]: Record<string, never>
  [Action.Place]: WindowInput & { readonly to: Destination }
  [Action.Focus]: WindowInput & { readonly delta?: -1 | 1 }
  [Action.Theme]: { readonly theme: string }
  [Action.Open]: OpenInput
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

export interface Listing {
  readonly windows: readonly WindowInfo[]
  readonly desktops: readonly { id: string; output: string; active: boolean }[]
  readonly outputs: readonly string[]
  readonly apps: readonly string[]
}

export type CommandValue = WindowRect | string | null
export type Result =
  | {
      readonly ok: true
      readonly target?: string
      readonly changed?: boolean
      readonly before?: CommandValue
      readonly after?: CommandValue
      readonly help?: string
    } & Partial<Listing>
  | { readonly ok: false; readonly error: string; readonly usage?: boolean }

export const refused = (error: string): Result => ({ ok: false, error })
export const invalid = (error: string): Result => ({ ok: false, error, usage: true })

export type Outcome = Result | Promise<Result>
export type Dispatch = <A extends Action>(id: A, input: Inputs[A]) => Outcome

export interface CommandContext extends Caller {
  /** The stable public ID of a live internal window. */
  windowId(id: string): string | undefined
  dispatch: Dispatch
}

export type Handler<A extends Action> = (input: Inputs[A], context: CommandContext) => Outcome

export interface Registry {
  register<A extends Action>(
    id: A,
    handler: Handler<A>,
    signal: AbortSignal,
    available?: () => boolean,
  ): void
}
