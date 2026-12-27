import type { Component } from 'solid-js'
import type { ShellWm, TerminalAppearance } from '../ui'
import type { LayoutModeValue } from '../wm'
import type { FilesModel } from './files'
import type { Settings, Preferences } from './preferences'

export const App = {
  Terminal: 'Terminal',
  Files: 'Files',
  Editor: 'Editor',
  Settings: 'Settings',
} as const
export type AppName = (typeof App)[keyof typeof App]
export const pinned = Object.values(App)

export const Panel = {
  Context: 'context-menu',
  System: 'system-menu',
  Layout: 'layout-menu',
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
  | 'present'
  | 'removeWindow'
  | 'toggleOverview'
  | 'setLayout'
  | 'openLayer'
  | 'closeLayer'
  | 'isOpen'
>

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

/** Only a document host supplies clients, resources and the manager. */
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
  ): Windows
  setTerminalAppearance?(appearance: TerminalAppearance): void
}
