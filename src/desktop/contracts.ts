import { Application as App, type Dispatch } from '../commands/contract'
import type { DesktopCommands } from '../commands/desktop'
import type { Component } from 'solid-js'
import type { ShellWm, TerminalAppearance } from '../ui'
import { WindowKind, type LayoutModeValue, type WindowView } from '../wm'
import type { BrowserDesktops } from './browser-desktops'
import type { CardPicker } from './card-picker'
import type { FilesModel } from './files'
import type { Settings, Preferences } from './preferences'
import type { InstalledProgram } from './programs'

export { App }
export type AppName = (typeof App)[keyof typeof App]
export type FileHandler = typeof App.Files | typeof App.Editor
export const pinned = Object.values(App)
export const TITLE_HEIGHT = 36

/** A guest chooses its own app id. Only the window kind identifies a shell. */
export function matchesApp(window: Pick<WindowView, 'kind' | 'appId'>, app: AppName) {
  if (app === App.Terminal) return window.kind === WindowKind.Terminal
  return window.kind === WindowKind.App && window.appId === app
}

export const Panel = {
  Context: 'context-menu',
  System: 'system-menu',
  Workspaces: 'workspaces',
  Commands: 'commands',
  Lock: 'lock',
} as const
export type PanelName = (typeof Panel)[keyof typeof Panel]

export type Windows = Pick<
  ShellWm,
  | 'engine'
  | 'views'
  | 'keys'
  | 'removeWindow'
  | 'toggleOverview'
  | 'setLayout'
  | 'openLayer'
  | 'closeLayer'
  | 'isOpen'
>

/** What the controls may do on an already presented output. */
export interface DesktopHost {
  readonly commands: DesktopCommands
  readonly dispatch: Dispatch
  readonly desktops?: BrowserDesktops
  readonly cards: CardPicker
  readonly settings: Settings
  readonly prefs: Preferences
  files(): FilesModel | undefined
  programs?(): readonly InstalledProgram[]
  canOpenTerminal(): boolean
  newTerminal(output?: string, signal?: AbortSignal): Promise<string | null> | void
  openEditor?(path?: string, signal?: AbortSignal): string | null | Promise<string | null>
  fileHandler?(path: string, signal: AbortSignal): FileHandler | Promise<FileHandler>
  progress?(): string
  restoreFocus(): void
  setTerminalAppearance?(appearance: TerminalAppearance): void
  readonly system?: {
    clipboardPending(): boolean
    confirmClipboard(): void
    reboot(): void
    powerOff(): void
  }
}

export interface WindowEvents {
  close(id: string): void
  focus(id: string | null, explicit: boolean): void
  dismissed(id: string): void
  overview(): boolean
  newTerminal(): void
}

export interface ClientProps {
  readonly preferences: Preferences
  readonly layout: LayoutModeValue
  readonly phone: boolean
  open(app: AppName): void
  commands(): void
  close(): void
  lock(): void
}

/** An isolated document supplies its own output and client components. */
export interface DesktopServices {
  readonly files: FilesModel
  readonly settings: Settings
  readonly Terminal: Component<ClientProps>
  readonly Editor: Component<ClientProps>
  attach(
    stage: HTMLElement,
    events: WindowEvents,
    lifetime: AbortSignal,
    titleHeight: number,
  ): Windows & Pick<ShellWm, 'present'>
  setTerminalAppearance?(appearance: TerminalAppearance): void
}
